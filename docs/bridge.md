# Laptop bridge protocol v1

The bridge carries TCP connections between a program on a remote box and a server
on the user's laptop through one ordinary SSH command session. It uses only the
session's stdin and stdout; it does not use `ssh -R`, a second connection, an API
endpoint, or a TLS layer of its own. SSH supplies peer authentication and
transport security.

The build emits `dist/ocbox-bridge.js` as a standalone ESM file with no shared
chunks or sibling `node_modules` requirement. K23-3 may install it on the box as
`~/.ocbox/bin/ocbox-bridge.js` and start this command:

```sh
ssh -T <host> node ~/.ocbox/bin/ocbox-bridge.js listen 127.0.0.1:8317
```

`listen` accepts an IPv4 loopback listener and rejects every other address. Port
zero is available only to the programmatic test API, not the CLI. The remote
process writes protocol frames to stdout, never logs there, and uses stderr only
for a fixed diagnostic on failure. Disable SSH pseudo-terminal allocation with
`-T` so the stdio channel stays binary-safe.

The laptop process calls `runLaptopBridge` from `src/bridge/laptop-side.ts` with
`ssh.stdout` as `input`, `ssh.stdin` as `output`, and a single configured target:

```ts
await runLaptopBridge({
  input: ssh.stdout,
  output: ssh.stdin,
  target: { host: '127.0.0.1', port: 8317 },
})
```

Every accepted connection on the box then becomes one multiplexed stream, and
the laptop dials `127.0.0.1:8317` for that stream. The target is fixed for the
session; OPEN frames deliberately contain no hostname or port. Separate laptop
targets require separate SSH bridge sessions. `startBoxBridge` in
`src/bridge/box-side.ts` returns the bound `port`, a `done` promise, and an
idempotent `close` callback. Its programmatic listener accepts port zero and
reports the assigned port. `runLaptopBridge` resolves after input EOF and rejects
on framing or transport failure.

The standalone entry also accepts `connect 127.0.0.1:<port>` to run the laptop
role over supplied stdio. Neither role is an HTTP parser or proxy itself: any
byte-oriented TCP protocol can use the transport.

## Version negotiation

Run:

```sh
node dist/ocbox-bridge.js --protocol-version
```

Protocol version 1 writes exactly `1` followed by a newline, writes nothing to
stderr, and exits zero. Any other output or exit status is a negotiation failure;
the caller must not start framed traffic. Invalid invocations print a fixed usage
line and exit 125. A framed-session failure prints only `Bridge session failed`
to stderr and exits 1.

## Wire format

All integers are unsigned and big-endian. Each frame has this layout:

| Offset | Size | Meaning |
| --- | ---: | --- |
| 0 | 4 | Body length, excluding this four-byte prefix |
| 4 | 1 | Protocol version, exactly `1` |
| 5 | 1 | Frame kind |
| 6 | 4 | Stream id |
| 10 | variable | DATA bytes; empty for all other kinds |

The complete encoded frame, including the prefix, is at most **1 MiB**
(1,048,576 bytes). The body is at least six bytes. DATA therefore carries at most
1,048,566 bytes. The incremental decoder reads the advertised length before
allocating a bounded body and rejects oversized lengths before reading the body.
A zero-length DATA frame is valid but normally never emitted.

Frame kinds are:

| Kind | Value | Direction and behavior |
| --- | ---: | --- |
| OPEN | 1 | Box to laptop. Opens a new stream and dials the configured target. |
| DATA | 2 | Either direction. Carries opaque bytes in order for that stream. |
| CLOSE | 3 | Either direction. Half-closes that sender-to-receiver direction. |
| RESET | 4 | Either direction. Aborts the stream and discards its local state. |

The box allocates nonzero stream ids, starting at 1 and increasing without reuse
for the life of a session. Decreasing or duplicate OPEN ids, OPEN sent to the box,
unknown versions or kinds, zero ids, payloads on control frames, invalid lengths,
and truncated frames invalidate the session. Protocol errors close stdio, the
listener, and every active socket without an error frame and never echo the
malformed bytes.

DATA, CLOSE, or RESET for an unknown stream id is ignored because it can arrive
late after that one stream has closed. It does not invalidate unrelated streams.
A target connection refusal or local socket error resets only its stream. CLOSE
means the sender has no more bytes; the receiver calls `end()` on the
corresponding local socket while preserving traffic in the other direction.
Both TCP sockets use explicit half-open handling to support request/response
protocols correctly.

A clean stdio EOF ends the whole session and destroys every active local socket.
Consequently, killing the SSH client closes both sides without waiting for any
stream timeout. There are no heartbeats, acknowledgements, reconnects, stream-id
reuse, or TLS features in v1.

## Backpressure

Each role serializes frames onto one stdio writer. After a TCP `data` event, that
socket is paused until its frame is accepted by the writer. In the receive
direction, a local socket that reports a full write buffer pauses further frame
decoding until its `drain` event. A slow target therefore exerts pressure on the
SSH channel and on the sending TCP connection instead of accumulating an
unbounded frame queue. A slow stream can apply backpressure to the shared
channel; bounded memory is the v1 guarantee, not per-stream quality of service.

The unit suite streams exactly 200,000,000 bytes through both roles to a
deliberately slow target in a child Vitest process started with
`--max-old-space-size=128`. It checks the full SHA-256 and asserts a sampled heap
plus external-memory ceiling below 96 MiB.

## Tests and worker-box live check

Run all repeatable unit and transport tests with:

```sh
pnpm vitest run test/bridge
```

These tests cover every two-chunk split and truncated prefix, exact 1 MiB frame
boundaries, malformed version/kind/id/control payloads, binary multiplexing,
half-close responses, per-stream refusals, session-wide malformed shutdown, and
the capped-heap 200 MB stream. The SSH live test is skipped unless explicitly
enabled.

The scripted live check requires POSIX `ssh`, `ssh-keygen`, and `/usr/sbin/sshd`.
On the worker box it runs both laptop and box roles on the same machine but keeps
them on opposite sides of a real `ssh localhost` command. It generates throwaway
host/client keys and an isolated sshd configuration in a new temporary
directory, uses a separate loopback listening port, and never changes or
restarts the shared SSH service. When run as root it creates the standard
`/run/sshd` privilege-separation directory if needed. All private processes and
temporary files are cleaned up by the test.

Run the acceptance check:

```sh
pnpm build
OCB_BRIDGE_LIVE_CHECK=1 pnpm vitest run test/bridge/live-check.test.ts
```

This takes about ten minutes. It verifies the exact version-probe contract, then
runs **50 parallel HTTP requests** through the bridge: one event-per-second SSE
stream for 600 seconds, one byte-hashed 20 MiB upload, and 48 deterministic
binary responses. Every request must arrive byte-identically. Finally it opens
six held HTTP connections, sends `SIGKILL` to the SSH client, and requires every
box-side socket to close within two seconds. Success prints a line like:

```text
BRIDGE_SSH_LIVE_OK requests=50 sse_seconds=600 upload_bytes=20971520 close_ms=...
```

For development only, `OCB_BRIDGE_SSE_SECONDS=2` shortens the SSE run. That
shortcut is useful for harness debugging but does **not** satisfy the ten-minute
acceptance check.
