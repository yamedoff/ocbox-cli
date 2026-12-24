import { type ChildProcess, spawn } from 'node:child_process'
import { request } from 'node:http'
import {
  type IncomingHttpHeaders,
  performServerHandshake,
  type ServerHttp2Stream,
} from 'node:http2'
import { Duplex } from 'node:stream'
import { setTimeout as sleep } from 'node:timers/promises'
import { shellQuote } from '../platform/shell-quote.js'
import { type Program, TargetError } from '../targets/contract.js'

/** Where the requests of the agent end up on this computer, and the key that place wants. */
export interface Upstream {
  readonly port: number
  readonly key: string
}

const READY = 'ocbox-tunnel-ready'

/**
 * Runs on the machine: an address there that carries every request back to this computer through
 * its own input and output, as HTTP/2. Its port and key are kept in a file there, so an agent
 * that outlives a lost connection finds the same ones again. The key keeps other users of the
 * machine out. Like every script that travels, it holds no single quote.
 *
 * Arguments: name of that file, and `keep` to leave it when this ends.
 */
const LISTENER = String.raw`
const http = require("node:http"), http2 = require("node:http2"), fs = require("node:fs");
const { join, dirname } = require("node:path"), { Duplex } = require("node:stream");
const file = join(require("node:os").homedir(), ".ocbox", "agent", process.argv[1]);
const keep = process.argv[2] === "keep";
let saved = "";
try { saved = fs.readFileSync(file, "utf8"); } catch {}
const old = (name) => (RegExp("^" + name + "=(.+)$", "m").exec(saved) || [])[1];
const key = old("OCBOX_KEY") || require("node:crypto").randomBytes(32).toString("hex");
let port = Number(old("OCBOX_PORT") || 0), session, tries = 0;
const leave = () => { if (!keep) try { fs.unlinkSync(file); } catch {} process.exit(0); };
const server = http.createServer((ask, answer) => {
  const { host, connection, "keep-alive": k, "transfer-encoding": t, upgrade, te,
    "proxy-connection": p, authorization, "x-api-key": x, ...headers } = ask.headers;
  if ((x || String(authorization).replace(/^Bearer /i, "")) !== key) return answer.writeHead(401).end();
  if (ask.url === "/ocbox/leave") return answer.end(() => process.exit(0));
  const stream = session.request({ ...headers, ":method": ask.method, ":path": ask.url });
  stream.on("response", (from) => {
    const to = {};
    for (const name of Object.keys(from)) if (name[0] !== ":") to[name] = from[name];
    answer.writeHead(from[":status"], to);
    stream.pipe(answer);
  });
  stream.on("error", () => answer.destroy());
  answer.on("close", () => { if (!stream.closed) stream.close(http2.constants.NGHTTP2_CANCEL); });
  ask.pipe(stream);
});
server.requestTimeout = 0;
server.on("error", (error) => {
  if (error.code !== "EADDRINUSE" || (tries += 1) > 30) { console.error(error.message); process.exit(1); }
  if (tries === 1) http.get({ host: "127.0.0.1", port, path: "/ocbox/leave", headers: { "x-api-key": key } }).on("error", () => {});
  setTimeout(() => server.listen(port, "127.0.0.1"), 100);
});
server.on("listening", () => {
  port = server.address().port;
  fs.mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, "OCBOX_PORT=" + port + "\nOCBOX_KEY=" + key + "\n", { mode: 0o600 });
  process.stdout.write("\n${READY}\n");
  const pipe = Duplex.from({ readable: process.stdin, writable: process.stdout });
  session = http2.connect("http://laptop", { createConnection: () => pipe, settings: { initialWindowSize: 8388608 } });
  session.on("error", leave);
  session.on("close", leave);
});
process.on("SIGHUP", leave);
process.on("SIGTERM", leave);
server.listen(port, "127.0.0.1");
`

export function listenerLine(name: string, keep: boolean): string {
  return `exec ${['node', '-e', LISTENER, name, keep ? 'keep' : 'drop'].map(shellQuote).join(' ')}`
}

/** Headers about one connection, which mean nothing on the next one. */
const HOP = new Set([
  'connection',
  'host',
  'http2-settings',
  'keep-alive',
  'proxy-connection',
  'te',
  'transfer-encoding',
  'upgrade',
])

function carried(headers: IncomingHttpHeaders | NodeJS.Dict<string | string[]>) {
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => !name.startsWith(':') && !HOP.has(name)),
  )
}

/** Answers one request of the agent. The key for the subscription never leaves this computer. */
function answer(stream: ServerHttp2Stream, headers: IncomingHttpHeaders, to: Upstream): void {
  stream.on('error', () => {})
  const path = String(headers[':path'])
  if (!path.startsWith('/v1/')) {
    stream.respond({ ':status': 404 }, { endStream: true })
    return
  }
  const upstream = request(
    {
      host: '127.0.0.1',
      port: to.port,
      method: String(headers[':method']),
      path,
      headers: { ...carried(headers), authorization: `Bearer ${to.key}`, 'x-api-key': to.key },
    },
    (response) => {
      if (stream.destroyed) return void response.destroy()
      stream.respond({ ':status': response.statusCode ?? 502, ...carried(response.headers) })
      response.pipe(stream)
      response.once('error', () => stream.destroy())
    },
  )
  upstream.once('error', () => {
    if (stream.destroyed) return
    if (stream.headersSent) stream.destroy()
    else stream.respond({ ':status': 502 }, { endStream: true })
  })
  stream.once('close', () => upstream.destroy())
  stream.pipe(upstream)
}

/** Waits for the listener's own line; a login script on the machine may print before it. */
function untilReady(child: ChildProcess, output: NodeJS.ReadableStream): Promise<void> {
  return new Promise((resolve, reject) => {
    let text = Buffer.alloc(0)
    let said = ''
    child.stderr?.on('data', (chunk: Buffer) => {
      if (said.length < 4_000) said += chunk
    })
    const onData = (chunk: Buffer): void => {
      text = Buffer.concat([text, chunk])
      const at = text.indexOf(`\n${READY}\n`)
      if (at === -1) return
      output.off('data', onData)
      output.pause()
      const rest = text.subarray(at + READY.length + 2)
      if (rest.length > 0) output.unshift(rest)
      resolve()
    }
    output.on('data', onData)
    child.once('error', reject)
    child.once('close', () =>
      reject(new TargetError(`The way back to this computer did not open.\n${said.trim()}`.trim())),
    )
  })
}

async function open(
  program: Program,
  to: Upstream,
  signal: AbortSignal,
): Promise<{ readonly closed: Promise<void> }> {
  const child = spawn(program.program, program.args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    ...(program.environment === undefined ? {} : { env: program.environment }),
  })
  const stop = (): void => void child.kill()
  signal.addEventListener('abort', stop, { once: true })
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => {
      signal.removeEventListener('abort', stop)
      resolve()
    })
  })
  child.stdin.on('error', () => {})
  await untilReady(child, child.stdout)
  const session = performServerHandshake(
    Duplex.from({ readable: child.stdout, writable: child.stdin }),
    { settings: { initialWindowSize: 8 * 1024 * 1024 } },
  )
  session.on('error', () => {})
  session.on('stream', (stream, headers) => answer(stream, headers, to))
  session.once('close', stop)
  return { closed }
}

/** Opens the way back, and opens it again whenever it is lost, until `signal` ends it. */
export async function keepTunnel(
  connect: () => Promise<Program>,
  to: Upstream,
  signal: AbortSignal,
): Promise<void> {
  let tunnel = await open(await connect(), to, signal)
  void (async () => {
    for (let wait = 1_000; !signal.aborted; ) {
      await tunnel.closed
      try {
        await sleep(wait, undefined, { signal })
        tunnel = await open(await connect(), to, signal)
        wait = 1_000
      } catch {
        wait = Math.min(wait * 2, 30_000)
        tunnel = { closed: Promise.resolve() }
      }
    }
  })()
}
