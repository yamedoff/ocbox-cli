# Coding-agent adapters: ownership and routing

## What it does
Adapters install narrowly owned hooks in supported Claude Code and Codex configurations. A covered PreToolUse event can route a shell command through `ocbox exec` into the selected Session and return a blocking decision so it is not repeated locally.

## Inside
Setup detects the executable and version and validates the supported schema, configuration layers and project trust. Planners merge only owned fragments while preserving unrelated settings. Content hashes and ownership manifests let doctor and remove detect drift and identify the adapter's changes; the Codex apply writer uses the plan's captured preimage, and Codex TOML edits preserve the surrounding document rather than replacing the user's configuration wholesale.

The Claude Code adapter pins Claude Code 2.0.51 and adds one PreToolUse/Bash hook (`ocbox agent hook claude-code`, 600-second handler timeout) plus the allow rule `Bash(ocbox exec:*)`. It reads managed, local, project and user settings by precedence; an unreadable source, a managed hook lock, or a deny/ask rule overlapping the owned allow rule stops setup with nothing written. A version probe runs `claude --version` with a 15-second limit before any file is read.

The Codex adapter pins Codex 0.153.4 and writes one PreToolUse fragment (id `ocbox-codex-<hash>`, 600-second timeout) into `config.toml` or `hooks.json` under `CODEX_HOME` (default `~/.codex`) or the project `.codex` folder. For `--layer project` the repository must be trusted in the user config, and a Session is required (`--session` or the active Session in the lifecycle file). Without `--yes` it only prints the plan; with it each file is backed up as `<file>.<time>.ocbox-backup`, written atomically and recorded in a per-layer manifest, and a failed write restores every file already written.

The hook reads and validates its input, applies routing and guard rules, invokes the exec runner with a recursion guard, and emits the adapter's decision. A routed call passes a 570,000 ms remote deadline inside the 600-second hook timeout, leaving a 30-second margin. Claude Code denies with exit 2; Codex writes a PreToolUse deny and exits 0 so it does not run the command locally. Explicit allow-local routes return without blocking; malformed input or an execution that never starts fails closed.

## Data it keeps
Owned fragment manifests, backups, original content hashes and selected configuration-layer paths. Agent settings remain the user's files. Tokens are read through the CLI credential boundary, not stored in hook configuration.

## States
Detected → source files read → planned → applied and owned; failure → rollback. Codex re-reads every target before apply and refuses the whole plan when a file changed since planning. Doctor reports drift, capability and trust findings and writes nothing. Removal deletes only ownership-proven fragments; ambiguity is reported instead of overwriting unrelated settings.

## Limits and config
Both adapters configure a 600-second hook deadline, a 30-second decision margin and a 570,000 ms remote exec timeout. Version pins and the offline capability matrices live in each adapter's `version.ts` and `capabilities.ts`. These are repository contracts; this guide does not claim a live installed-agent acceptance run.

## When it fails
Unsupported versions, untrusted project configuration, managed hook locks, overlapping rules, file drift and missing ownership evidence stop the relevant write or route. `applyCodexChangePlan` writes a previously computed plan, re-reads every target and refuses the whole plan with `CODEX_APPLY_CONFLICT` when a file changed since planning, and rolls back completed writes after a later failure. A hook timeout or cancellation is distinct from the remote command's exit code. Claude Code doctor exits 1 when a check fails; Codex doctor throws when any check has status fail.

## Code evidence
Claude policy/setup/doctor/remove: `src/agents/claude-code/planner.ts:272–885`, `src/agents/claude-code/merge.ts:120–412`. Codex planning/apply/doctor: `src/agents/codex/planner.ts:452–814,1227–1277,1329–1576`, `src/commands/agent/setup.ts:51–193`. Routing: `src/agents/claude-code/hook.ts:115–151`, `src/agents/codex/hook-helper.ts:80–149`, `src/agents/codex/hook.ts:66–155`; command boundaries: `src/commands/agent/hook.ts:174–306`. Timeout and version constants: `src/agents/claude-code/timeouts.ts:32–73`, `src/agents/claude-code/version.ts:94–135`, `src/agents/codex/timeouts.ts:33–92`, `src/agents/codex/version.ts:136–203`.

Verified against yamedoff/ocbox-cli @ 3729e2ade026491044a2e21ea10adbe87170d2b5
