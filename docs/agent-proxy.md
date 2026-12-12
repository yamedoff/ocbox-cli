# Managed local agent proxy

`ocbox agent connect claude` and `ocbox agent connect codex` authorize a separate
subscription grant inside an ocbox-managed CLIProxyAPI process. They do not read
or modify Claude Code's or Codex's own login state. CLIProxy writes its auth files
only below `<ocbox state>/agent-proxy/auth`, so token refresh in this proxy cannot
race either local application's credential store.

## Sign in and inspect state

```sh
ocbox agent connect claude
ocbox agent connect codex
ocbox agent connect claude --no-browser
ocbox agent status --json
```

`--no-browser` prints the validated vendor authorization URL. Claude's local
OAuth callback uses `localhost:54545`; Codex uses `localhost:1455`. The vendor
flow can also ask for a pasted callback URL after a delay. The command finishes
successfully only after the vendor exits successfully and a new or changed
matching auth file is visible. It never prints the auth filename or reads auth
contents for status.

The JSON result envelope has this non-secret data shape:

```json
{
  "claude": "not-signed-in",
  "codex": "not-signed-in",
  "proxy": {
    "installed": false,
    "running": false,
    "endpoint": null,
    "releaseVersion": null
  }
}
```

When signed in, the corresponding value is `signed-in`. A running proxy has an
endpoint such as `http://127.0.0.1:43117`; the port is selected on first start,
recorded per state directory, and reused on restart. Do not assume CLIProxy's
upstream default port. `agent status` does not install or start anything.

The proxy uses CLIProxy's own browser/device-independent OAuth login flags, not a
reimplementation of either provider's authorization flow. Vendor output is
bounded and filtered: only a validated provider authorization URL and the static
manual-callback prompt cross the output boundary. Proxy daemon output is
discarded, file/request/debug logging is disabled, and errors use fixed text.

## Locked-down local interface

ocbox writes `<ocbox state>/agent-proxy/config.yaml` with owner-only permissions
(and a current-user ACL on Windows). Its effective security settings are:

- `server.host` is exactly `127.0.0.1`; remote management, the management panel,
  plugins, pprof, and persistent/request/file logging are disabled.
- `routing.retry.request-retry` is `0`.
- `oauth.providers.claude.disable-claude-cloak-mode` is `true`.
- `oauth.providers.codex.disable-codex-cloaking` is `true`.
- `access.api-keys` contains only one random `ocbox-local-...` client key.
- `oauth.auth-dir` is the managed auth directory and no provider upstream keys
  are configured.

The random client key is unrelated to both subscription tokens and hosted
OpenCloudBox credentials. `AgentProxyClientKeyStore` persists it below the state
directory's credential storage with `0600`/`0700` Unix permissions and a
current-user-only verified Windows ACL. Config writes protect an empty temporary
file before writing any key bytes.

For the K23-3 consumer and later local clients:

1. Resolve state with `resolveAgentProxyPaths` in `src/agent-proxy/config.ts`.
2. Install through `ensureAgentProxyInstalled` in `src/agent-proxy/release.ts`.
3. Obtain the secret through `AgentProxyClientKeyStore.getOrCreate`; never log it.
4. Call `AgentProxyProcess.start` with the binary path, key and pinned version.
   Its result's `endpoint` is the local API base URL. A state-directory control
   lock, recorded native process start identity, matching release/config, and
   `/healthz` check keep one managed instance. A stale or reused PID is never
   signaled, and a changed release or client key restarts the managed daemon.
5. `agentSignInStatus` inspects only auth filenames/metadata. `stop` is the orderly
   lifecycle operation for tests and future management commands.

No bearer material is present in `AgentProxyProcess.status()` or the CLI status
result. The local proxy must not be exposed through SSH or a box.

## Pinned release and platform support

Version `8.1.23` and every supported archive's SHA-256 are pinned in the single
`AGENT_PROXY_RELEASE` record in `src/agent-proxy/release.ts`; archive URLs and the
version in their names derive from that record. An upgrade changes that record
and its expected hashes, nothing else in the implementation.

| Host | Architecture | Official CLIProxyAPI asset |
| --- | --- | --- |
| Linux (glibc 2.17 baseline) | x64 | `CLIProxyAPI_8.1.23_linux_amd64.tar.gz` |
| Linux (glibc 2.17 baseline) | arm64 | `CLIProxyAPI_8.1.23_linux_aarch64.tar.gz` |
| macOS | x64 | `CLIProxyAPI_8.1.23_darwin_amd64.tar.gz` |
| macOS | arm64 | `CLIProxyAPI_8.1.23_darwin_aarch64.tar.gz` |
| Windows | x64 | `CLIProxyAPI_8.1.23_windows_amd64.zip` |
| Windows | arm64 | `CLIProxyAPI_8.1.23_windows_aarch64.zip` |

Other Node platforms/architectures (including FreeBSD, 32-bit hosts and the
upstream `no-plugin` variants) are unsupported. Linux musl-only systems such as
Alpine are not covered by these glibc builds. `agent status` still reports local
state on an unsupported host; `agent connect` stops before downloading anything.

The first connect downloads the host archive from the official
`router-for-me/CLIProxyAPI` GitHub release and requires the system `tar` tool
(available on supported macOS/Linux and current Windows releases). The archive
must match its pinned SHA-256 before extraction. Only the flat CLIProxy executable
member is selected, without a shell. The installed binary gets a separate digest
record and is re-hashed before later use; flipped bytes in either a download or
the installed executable produce a checksum error. Installation publishes a
versioned directory under `<ocbox state>/agent-proxy/releases` with one rename,
and a per-release lock prevents competing installers.
