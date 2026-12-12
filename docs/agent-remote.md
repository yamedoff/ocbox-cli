# Coding agents on SSH hosts

`ocbox claude --host user@machine` and `ocbox codex --host user@machine` run the
interactive agent on an SSH machine while its model requests use the subscription
grant in the laptop's managed CLIProxy. This is direct SSH between machines the
user controls. It performs no hosted-box discovery or separate token provisioning, nor does it
relay traffic through OpenCloudBox.

## Prerequisites and sign-in

The laptop needs the ocbox prerequisites for `ocbox agent connect`. The SSH
account needs POSIX utilities, Node.js, tmux, and the corresponding `claude` or
`codex` executable on `PATH`. SSH uses the user's ordinary OpenSSH configuration,
including host aliases, keys, agent authentication and host-key checking.

Sign in on the laptop before starting a remote subscription session:

```sh
ocbox agent connect claude
ocbox claude --host user@machine

ocbox agent connect codex
ocbox codex --host user@machine
```

Starting a remote agent also installs and starts the pinned local CLIProxy when
needed. The subscription login files stay in the laptop's ocbox-managed auth
directory; the commands neither read them nor copy them to the SSH machine.

## What is installed on the host

The standalone K23-1 bridge is atomically installed at
`~/.ocbox/bin/ocbox-bridge.js`, and protocol version 1 is verified before framed
traffic starts. Its loopback listener is `127.0.0.1:8317`. OpenSSH multiplexing is
disabled with `ControlMaster=no` and `ControlPath=none`, so the bridge has an
exclusive binary-safe stdio channel. The interactive attachment is a separate
`ssh -tt` process.

For Claude, ocbox merges only these values into `~/.claude/settings.json`:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:8317",
    "ANTHROPIC_AUTH_TOKEN": "ocbox-host-<per-host-dummy>"
  }
}
```

For Codex, ocbox selects the `ocbox` provider and writes these values into its
`[model_providers.ocbox]` table in `~/.codex/config.toml`:

```toml
name = "ocbox local subscription"
base_url = "http://127.0.0.1:8317/v1"
wire_api = "responses"
requires_openai_auth = true
```

`~/.codex/auth.json` is replaced, with a reversible backup, by a JSON object with
one `OPENAI_API_KEY` containing the same kind of per-host dummy key. No Claude
credential or login JSON is created. In particular, ocbox does not create
`~/.claude.json` or `~/.claude/credentials.json`, and it never copies either
vendor's laptop login files.

All settings writes are atomic. Baseline copies and an ownership manifest live
under `~/.ocbox/agent-remote/` with owner-only file permissions. Unrelated JSON
keys, TOML values and provider-table fields are retained.

## Why a dummy key works

CLIProxy accepts its own random local client key, which is different from both a
vendor subscription token and an SSH host's dummy key. The host dummy is derived
from the local client key and the exact SSH destination, so different destinations
receive different values and a rerun receives the same value.

The K23-1 laptop bridge targets a separate IPv4-loopback HTTP forwarder. That
forwarder replaces `Authorization` and `x-api-key` with the local client key and
forwards the request to the managed CLIProxy. It does not log requests or copy the
accepted key into host settings. Both listeners are loopback-only; the bridge and
SSH provide the transport between them.

## Attach, detach and reconnect

Each agent/destination pair has one deterministic tmux session. The command runs
`tmux new-session -A`, creating the session on the first run and attaching to the
same session thereafter. Use tmux's normal detach binding (`Ctrl-b`, then `d`) to
leave the agent running.

Exit status 255, a lost bridge, or killed SSH clients trigger reconnection. Delays
start at one second and increase exponentially to a 30-second maximum; there is no
fixed retry-count cutoff. A reconnection reattaches to the existing tmux session
instead of restarting the agent. An ordinary detach or remote-agent completion
returns normally, while a nontransport attachment failure is reported rather than
retried forever.

Rerunning the same command also reattaches. This allows the remote agent to keep
running while the laptop command is completely stopped or disconnected.

## Restore host settings

Restore both adapters, without a separate confirmation flag:

```sh
ocbox agent remove --host user@machine
```

An optional adapter argument restores only one:

```sh
ocbox agent remove claude --host user@machine
ocbox agent remove codex --host user@machine
```

Removal stops the selected owned tmux sessions. If installed files have not
changed, their original bytes are restored exactly. If unrelated settings changed
while installed, removal restores only still-owned values and preserves the other
edits. Files created by ocbox are deleted when no owned values remain. The last
removed adapter also deletes the ownership manifest, backups and bridge.

For safety, reinstalling refuses to overwrite a Codex `auth.json` changed
independently after installation. Removal preserves a deleted auth file as absent
instead of recreating an old login. Original auth bytes are restored only when the
current file is still the owned dummy or is already explicitly restorable to that
baseline; a separately changed non-null file refuses all removal writes. Removal
computes and validates all config merges before writing any of them. Local
`ocbox agent remove codex|claude-code` behavior is unchanged; `--host` selects the
remote restoration path.

## Tests and localhost acceptance

The ordinary suite uses in-memory file ownership checks and a real loopback HTTP
forwarder check:

```sh
pnpm vitest run test/agent-remote
```

The scripted acceptance uses the built CLI with an isolated sshd, isolated remote
home, private tmux socket directory, and deterministic fake `claude`/`codex`
processes. A private network namespace keeps the required remote port 8317 away
from shared box listeners. It does not restart the shared SSH service, contact a
vendor login flow, or use subscription credentials.

```sh
pnpm build
OCB_AGENT_REMOTE_LIVE_CHECK=1 pnpm vitest run test/agent-remote/live-check.test.ts
```

The full check exercises both commands through real SSH and the managed local
CLIProxy, kills the exact attached SSH client, verifies automatic reattachment to
the same agent PID, detaches completely for **300 seconds**, reruns the command,
and checks the same tmux-backed process and proxied health traffic. It inspects
host settings and dummy-only auth, adds unrelated settings while installed, and
verifies `ocbox agent remove --host` preserves those edits and restores the baseline.
Timings and the final `AGENT_REMOTE_SSH_LIVE_OK` line identify the completed run.

`OCB_AGENT_REMOTE_DISCONNECT_SECONDS=2` and
`OCB_AGENT_REMOTE_STARTUP_TIMEOUT_MS=30000` are useful for a development rehearsal;
that shortened run is not the five-minute acceptance. Linux with root namespace
permission, `unshare`, `nsenter`, `ip`, `ssh`, `ssh-keygen`, `/usr/sbin/sshd`, tmux
and a working CLIProxy download are required for this opt-in check.

A real Claude/ChatGPT subscription streaming, tools, and compaction task and the
PC-local `claude -p hi` check require the owner's login and are deliberately not
part of this non-subscription test.

## SSH transport API for later consumers

`src/agent-remote/ssh.ts` keeps the reusable surface small:

- `sshArguments(destination, remoteArgv, allocateTty?)` validates one destination,
  forces ControlMaster off and uses `shellJoinArgv` for one remote command.
- `spawnSsh` invokes the system executable directly with `shell: false` and normal
  Node spawn options (except a local shell).
- `runSsh` supplies bounded captured output and optional stdin bytes without
  including raw remote stderr in thrown errors.
- `SystemSshFiles` implements bounded atomic `read`/`write`/`remove` operations
  relative to the remote home, plus `run` and `spawn` for session consumers.

Callers provide structured argv, never a prejoined local-shell command. Relative
file paths reject traversal, and settings/dummy bytes travel over stdin rather
than in process arguments.
