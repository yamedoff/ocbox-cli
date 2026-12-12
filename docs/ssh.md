# SSH into an OpenCloudBox box

`ocbox ssh` opens a shell on one of your running OpenCloudBox boxes through the
region's SSH gateway. It uses the system's OpenSSH client, not a JavaScript SSH
implementation.

## Usage

```sh
# Interactive shell on the selected box
ocbox ssh

# Interactive shell on an explicit hosted box or Session
ocbox ssh bnd_...
ocbox ssh ses_...

# Run one remote command; each token after -- is one argument
ocbox ssh -- hostname
ocbox ssh bnd_... -- printf '%s\n' 'argument with spaces'
```

With no box argument, the command uses the same selected Session as `ocbox
status` and `ocbox exec`. An explicit selector can be a hosted `ses_` Session ID,
a hosted `bnd_` box ID, or a local Session/Sandbox ID known to the CLI. The
standard hosted API URL, project, config, state-directory and authentication
resolution rules apply. A missing, stopped, destroyed, or different-owner box is
reported through the existing typed CLI error boundary; the CLI does not try a
local shell as a fallback.

The delimiter is required for a remote command. `ocbox ssh --` is rejected, and
unexpected flags or more than one positional argument before the delimiter are
not silently reinterpreted as remote input.

## Credentials and OpenSSH

Every invocation resolves the box and calls `POST
/v1/sessions/{id}/ssh-access` once. The service supplies the gateway host, port,
provider sandbox user, a short-lived SSH-only token, and its expiry. No custom
TTL is requested: the service default is 60 minutes and `expiresAt` is
authoritative. A later invocation mints a fresh grant rather than reusing an old
one.

The token stays in memory and is passed only in the contract-specified SSH
username, `<user>#<token>@<host>`. It is not printed, written to an ocbox output
envelope, included in thrown errors, or saved in a temporary credential file.
No `0600` token artifact is needed. OpenSSH's ordinary behavior is otherwise
unchanged: host-key prompts and updates to the user's normal `known_hosts` file
remain under OpenSSH's control.

The command starts `ssh` directly with `shell: false`, inherited stdio, and
`ControlMaster=no` plus `ControlPath=none`. On Windows it selects `ssh.exe`.
These choices leave no ocbox-owned control socket or background agent process.
`LogLevel=QUIET` and `NumberOfPasswordPrompts=0` prevent OpenSSH itself from
echoing the credential-bearing username in a diagnostic or password prompt.
PTY and host-key prompts are retained, as are normal host-key file updates.
The command does not request remote forwarding (`-R`).

Interactive sessions use `-tt`. A one-shot command uses `-T`; its structured
argv is POSIX-quoted into the single remote command string OpenSSH sends to the
box. No local shell parses the command, including on Windows. Remote programs
therefore receive spaces, quotes, empty arguments and leading dashes as argument
data rather than as extra ocbox flags.

Use only an ordinary interactive shell or one-shot commands through this
command. Coding-agent setup, long-lived stdio bridge installation and tmux
reconnection are separate features and are not started by `ocbox ssh`.

## Terminal streams, interrupts and status

Remote stdout and stderr are inherited directly and are not captured, redacted,
or rewritten by ocbox. Consequently, remote application output is never an
ocbox JSON result envelope. When `--json` or `--jsonl` is present, the usual
structured envelope is used for CLI-side refusals; successful remote bytes stay
raw.

OpenSSH owns the terminal after it starts. Ctrl-C and terminal resize behavior
follow the local OpenSSH client and the remote pty; the CLI does not intercept
interactive Ctrl-C. The command returns the SSH client's exit status unchanged,
including a remote command's nonzero status and SSH's connection/authentication
failure status. If the local SSH process itself ends from a signal, the CLI
maps it to the conventional `128 + signal` status. An expired or refused token
is not retried or relabelled as a successful connection.

## Verification

`test/commands/ssh.test.ts` and `test/agent-remote/ssh.test.ts` cover active and
explicit box resolution, generated-client requests, response shape failures,
provider refusals, token secrecy, interactive versus command argv, gateway and
port forwarding to OpenSSH, Windows executable selection, POSIX remote quoting,
exit statuses, signals, and native credential-refusal statuses. The repository
CI matrix runs these tests on Linux, macOS and Windows. Those matrix runs are
not live SSH gateway tests on every OS; a real remote login on each client OS
requires that OS and is reported separately when performed.
