# Contributing

Open a focused branch and pull request against `main`. Keep changes within the
approved issue or milestone; architecture, dependencies, public behavior, and
security promises require maintainer approval before implementation.

Use the exact toolchain documented in the README. Before requesting review, run:

```sh
pnpm install --frozen-lockfile
pnpm run typecheck
pnpm run lint
pnpm run format:check
pnpm run test
pnpm run build
pnpm run cli:smoke
pnpm run dependencies:check
pnpm run licenses:check
```

Never commit credentials, generated build output, local environment files, or
unrelated changes. Commit messages should explain one coherent change.

The release staging smoke gate (`.github/workflows/release-smoke.yml`) runs on
manual dispatch and on `v*` release tags, never on pull requests. On Linux,
macOS and Windows it packs the release (`pnpm run pack:release`) and installs
those files with the real install scripts, not a published GitHub asset. It then
asserts that the `ocbox` on `PATH` reports the version in the checkout's
`package.json`, so the smoke cannot pass on a stale or foreign install.

`scripts/staging-smoke.mjs` then drives the installed command against staging in
throwaway directories: it verifies the stored login with
`ocbox auth status --verify` before `init` creates or reuses the project, then
lists sizes, starts a box, runs one `exec` command in it, lists the Sessions
with `ls`, and destroys the box. The destroy runs in a `finally` step even after
a failure.

The journey runs `ocbox auth logout` after the destroy — and after a failed
verify, `init` or lifecycle step — only when the injected setup reports a truly
dedicated per-run login. The legacy `OCB_STAGING_CLI_TOKEN` seed is one shared
credential used by all three OS jobs and is not dedicated, so it is never logged
out: revoking it in one job would break the others. A logout the CLI does not
confirm as revoked is surfaced with the CLI's own reason — a warning on a
passing run, part of the error on a failing one — never hidden.

The gate needs the repository secrets `OCB_STAGING_API_URL` and
`OCB_STAGING_CLI_TOKEN`. It fails on its first step when either is missing and
never prints their values.

Do not publish a release until all three OS smoke jobs pass. The release job, or
the manual release steps, must depend on all three; on a tag push, wait for the
workflow to succeed before publishing.

When the smoke gate cannot run because its token is not configured, the live
release check runs elsewhere instead. After that check passes for the tagged
commit, a maintainer starts **Publish release** by hand (`workflow_dispatch`)
with the existing tag and a link to the passing check run. The workflow refuses
a tag that does not exist or a link that is not an Actions run, and records the
link in the run summary.

This public repository runs a content guard for internal terms on pull requests
and branch pushes. It checks added lines and new filenames; the private pattern
list is maintained only in a repository secret. When that secret is unavailable,
including on fork pull requests, the guard skips with a notice.

PR scans compare the event's head commit with the merge base of the event's base
and head commits (the three-dot diff), using complete history. They do not use
the checkout's synthetic PR merge commit. A PR targeting an older branch can
include earlier work since that merge base; target the intended integration
branch to review just the intended slice. Push scans compare `before` and
`after`; a new branch's all-zero `before` scans all content in its first push.

To audit every tracked file in the current working tree, including uncommitted
edits, load a newline-separated pattern file into the environment and run:

```sh
LEAK_GUARD_PATTERNS="$(cat /path/to/private-patterns.txt)" node scripts/leak-guard.mjs --full-tree
```

Keep that file outside the public repository. The audit does not require a
GitHub event. It scans binary file bytes and symlink targets without following
links, excludes untracked files and submodule contents, and fails if tracked
files cannot be read or the index has unresolved conflicts. Findings are JSONL
objects with only `file`, `line`, and `pattern` (the one-based pattern index);
line zero represents a filename. It prints no matching content or expressions.
Exit status is zero for a clean scan and one for findings or an audit error.
Unlike diff scans, a full-tree audit fails if patterns are unavailable.
