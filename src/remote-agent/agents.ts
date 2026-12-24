import { shellQuote } from '../platform/shell-quote.js'

export type AgentName = 'claude' | 'codex'

interface Agent {
  readonly title: string
  readonly package: string
  /**
   * A shell line that starts it, with `OCBOX_PORT` and `OCBOX_KEY` set. What it needs is passed
   * to this one process: the settings of the agent on the machine are not touched.
   */
  readonly start: string
}

const CODEX_PROVIDER = [
  'name = "ocbox"',
  'base_url = "http://127.0.0.1:$OCBOX_PORT/v1"',
  'env_key = "OCBOX_KEY"',
  'wire_api = "responses"',
].join(', ')

export const AGENTS: Readonly<Record<AgentName, Agent>> = {
  claude: {
    title: 'Claude Code',
    package: '@anthropic-ai/claude-code',
    start:
      'export ANTHROPIC_BASE_URL="http://127.0.0.1:$OCBOX_PORT" ' +
      'ANTHROPIC_AUTH_TOKEN="$OCBOX_KEY"; exec claude',
  },
  codex: {
    title: 'Codex',
    package: '@openai/codex',
    start:
      'export OCBOX_KEY; exec codex -c model_provider=ocbox -c ' +
      `"model_providers.ocbox={ ${CODEX_PROVIDER.replaceAll('"', '\\"')} }"`,
  },
}

/** Where people and we install agents, which the shell of a single command often leaves out. */
const FIND = 'PATH="$PATH:$HOME/.local/bin:$HOME/.ocbox/agent/node_modules/.bin"; export PATH'

/** Installs the agent if the machine has none, in a folder of ours, and says whether tmux is there. */
export function prepareLine(name: AgentName): string {
  return `${FIND}
if ! command -v node >/dev/null; then echo "ocbox ${name} needs Node.js on the machine" >&2; exit 1; fi
if ! command -v ${name} >/dev/null; then
  echo "ocbox: installing ${AGENTS[name].title} on the machine" >&2
  npm install --loglevel=error --no-fund --no-audit --prefix "$HOME/.ocbox/agent" ${AGENTS[name].package} >&2 || exit 1
fi
if command -v tmux >/dev/null; then echo tmux; fi`
}

/** `file` is the one the way back keeps its port and key in. */
export function agentLine(
  name: AgentName,
  args: readonly string[],
  file: string,
  tmux: boolean,
): string {
  const start = [AGENTS[name].start, ...args.map(shellQuote)].join(' ')
  const line = `${FIND}\n. "$HOME/.ocbox/agent/${file}"\n${start}`
  if (!tmux) return line
  // Attaches when it is already there, so coming back finds the same conversation.
  return `exec tmux new-session -A -D -s ${file} ${shellQuote(`exec sh -c ${shellQuote(line)}`)}`
}
