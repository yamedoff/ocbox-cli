# Execution engine

`ocbox exec` is registered as a thin oclif adapter over `runExecutionCommand`, the
provider-neutral execution runner. The adapter resolves the selected Session and
its v0.1 primary Sandbox binding through the lifecycle service and hands that
target to the existing parser/runner/service. It never invokes a local shell and
never claims remote isolation.

## CLI usage

`ocbox exec [OPTIONS] -- ARGV...` runs one structured command in the selected
Session's primary running Sandbox. `--session` selects an explicit active Session;
otherwise the lifecycle-selected Session is used. Host flags `--api-url`, `--config`,
`--state-dir`, and `--no-color` are consumed by the adapter and never reach the
execution grammar. Missing selection, terminal/non-active Sessions, missing
bindings, and unsupported capabilities are rejected with typed `OcboxError`
codes surfaced in the bounded result envelope; a Session or Sandbox is never
silently created or replaced.

## One request for a quick command

A hosted start asks the service to wait for the command's end, so a command that
ends quickly is one request: the answer carries its output and exit code. After
two seconds without an answer the CLI repeats the start under the same
idempotency key and without the wait. The same key means the same command, so the
repeat answers with the running execution and never starts a second one; the CLI
then follows its events, and output appears as it is written. Ctrl-C pressed in
those first two seconds takes effect when one of the two answers arrives.

The events are also read when the answer cannot stand in for them: the command
wrote to both stdout and stderr (the answer does not keep their order), its
output was cut, or it is not plain UTF-8.

## `--sync`: local edits and a command together

`ocbox exec --sync -- npm test` makes sure the box has the local tree before the
command runs.

1. The CLI scans the folder, with the same ignore rules as `ocbox sync push`, and
   compares it with what the box was last sent. This uses local state only.
2. Up to 50 added or changed files that pack into 40 KiB travel in the start
   request. The box writes them just before the command.
3. Everything else is an ordinary push first: the first sync, a larger change, an
   empty directory, or a conflict settled by `sync pull`. A deletion is refused
   until `ocbox sync push --delete`, as in any push.

Each file names the version it replaces. If the box holds another one, nothing is
written and the command does not run; the CLI then does an ordinary push, which
either applies the edits or names the files that changed on both sides. A service
that does not know files refuses the request before it runs anything, and the CLI
pushes instead. The command never runs on a tree older than the local one.

What was sent is recorded in `sent.json` beside the saved sync state, and the next
push folds it into the saved tree. Losing that record costs one extra push.

## Grammar and validation

Structured mode is `ocbox exec [OPTIONS] -- ARGV...`. Every argument remains a
separate string through parsing, `ExecRequest`, the helper request frame, and
`spawn(executable, args, {shell: false})`. Empty arguments, spaces, Unicode, and
shell metacharacters remain literal. Explicit shell mode is
`ocbox exec [OPTIONS] --shell COMMAND`; it is mutually exclusive with argv mode
and maps only to `/bin/bash -lc COMMAND` on a compatible Linux image.

Options include `--session`, normalized absolute sandbox `--cwd`, positive
second `--timeout-seconds`, repeatable non-secret `--env NAME=VALUE`, and
mutually exclusive `--json`/`--jsonl`. The millisecond `--timeout` remains as a
hidden, deprecated alias: it still works and warns on stderr, while
`--timeout-seconds 300` sends `timeoutSeconds: 300` to the hosted service. The
two flags are mutually exclusive, so `--timeout 300000` and
`--timeout-seconds 300` both ask for five minutes. The hosted
`ocbox` provider cannot carry `--cwd` or `--env` in its create-execution request,
so it refuses either option with `CAPABILITY_UNSUPPORTED` before dispatch; omit
them and use the box workspace, putting any environment setting in the command
or image. The fake provider carries both to its local helper. Adapter-owned
recursion markers used by routed agent hooks are tolerated but not transmitted.
Parsing and target validation finish before the provider mutation. The target must contain the selected active Session, its
active primary running Sandbox, and streaming plus cancellation capabilities.
Explicit Session IDs, provider timeout limits, shell compatibility, environment
names/values, and output mode are checked before execution.

## Streams, cancellation, and exit policy

`started`, `stdout`, `stderr`, and `completed` events carry one execution ID,
strictly increasing global sequence values, and nondecreasing UTC timestamps. On
the hosted provider the stream's own ID is the CLI-local one (the hosted service
never sees it), so every JSONL event's `executionId` is replaced with the hosted
ID once acceptance resolves it: all three output surfaces — the human line, the
`--json` envelope and the `--jsonl` events — then name the same execution, the
one `execution get` and `cancel` accept.
Bytes remain bytes in memory. Human output writes them directly. JSONL emits each
event in order with byte fields encoded as base64. JSON drains the complete stream
while retaining a bounded prefix per stream, then emits total/retained byte counts
and exact truncation flags. Every sink write is awaited, so the provider iterator
is the backpressure boundary and output floods do not create an unbounded buffer.

The stream ending is not proof the output was complete. The hosted server keeps
at most `outputLimitBytes` of a command's combined output and sets `truncated`
when it dropped the rest; the domain `ExecResult` carries `truncated`,
`outputBytes` and `outputLimitBytes` so the final envelope reports it. When the
server says truncated, both captured streams carry `truncated: true` and use the
server's produced total, the same rule `ocbox logs` applies to a stored result.
Human mode prints one stderr line naming `ocbox logs <execution-id>`; the local
fake provider's helper keeps every byte and reports `truncated: false`.

The first Ctrl-C requests provider cancellation. If that request is refused, the
run stops waiting for the event stream or a terminal result and promptly reports
`EXECUTION_CANCEL_FAILED` with exit 125: the command was not confirmed stopped, so
it may still be running, and `ocbox cancel` can retry the cancellation. This is
the `infrastructure_error` outcome, not `cancelled`. Human mode prints the
guidance on stderr; JSON and JSONL carry it in the result envelope as
`error.code: EXECUTION_CANCEL_FAILED` and `error.message`. A terminal result that
already won the race remains authoritative and is reported unchanged. A second
Ctrl-C returns 130 without waiting for a stuck cancellation request and does not
destroy the Session. Timeout and cancellation are typed terminal outcomes. When
the provider accepts the command, human mode writes one stderr line,
`execution <id> accepted`, before any command output, and never adds it to the
program's stdout. "Accepts" is the start reply, not the launch: the hosted API
answers at acceptance, the `started` event follows only once the box adopts the
command, and a launch that fails or is interrupted before it starts writes no
`started` event. The line is still written, so the ID in the run's own error
(`run \`ocbox cancel\` …`) is one the user has already seen. `--json` carries the
same `executionId` as a result field instead of a line, and every `--jsonl`
event carries it from acceptance onward instead of the stream's local ID. On the
hosted provider, the printed ID is the hosted execution ID that
`execution get` and `cancel` accept for the same run; `exec` resolves it from
the provider's recorded mapping before writing the line. The fake provider prints
its local execution ID. A cancellation observed through the event
stream or Execution state is the `cancelled` outcome, not an infrastructure
timeout.

| Outcome                                    |          CLI exit | Structured discriminator |
| ------------------------------------------ | ----------------: | ------------------------ |
| Remote exit or signal                      | Remote 0–255 code | `remote_result`          |
| Timeout                                    |               124 | `timeout`                |
| User validation or refusal                 |                 1 | `user_error`             |
| Authentication or authorization failure    |                 1 | `auth_error`             |
| Provider, transport, or internal failure   |               125 | `infrastructure_error`   |
| Interrupt without observed terminal result |               130 | `cancelled`              |
| Interrupt, cancellation refused            |               125 | `infrastructure_error`   |

A remote program may itself return 124, 125, or 130. JSON and JSONL therefore
always carry the discriminator rather than asking automation to infer an outcome
from the process code.

## Fake-provider scope and evidence

`FakeProviderExecution` uses `LocalProcessExecutionHarness` to exercise the public
provider port deterministically. The fake provider exposes this port so the built
CLI can be invoked end to end without a paid dependency. The harness starts
processes on the developer or CI host. It is only a contract/integration test
fixture and is neither a sandbox adapter nor proof of isolation. It uses a bounded
producer queue, tears down the process tree on timeout/cancellation, and stops
producers when a consumer abandons the event stream.

The test matrix covers literal argv values, Unicode split boundaries, binary
frames, malformed/truncated/oversized frames, shell gating, nonzero and reserved
remote exits, missing binaries, signals where supported, output floods,
backpressure, disconnects, result/event disagreement, timeout, process-tree
cancellation, cancellation failure, first/repeated interrupts, safe error
envelopes, and credential-shaped diagnostic canaries. CI runs the suite on Windows
and Ubuntu with the pinned toolchain. Real provider transport, image installation,
TTY/stdin, output retention, and provider-specific quoting remain later tasks.
