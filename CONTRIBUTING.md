# Contributing

Open a focused branch and pull request against `main`. Keep changes within the
approved issue or milestone; architecture, dependencies, public behavior, and
security promises require maintainer approval before implementation.

Use Node.js 24.20.0 and pnpm 11.24.0, as `package.json` pins them. Before requesting review, run:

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

The release staging smoke (`.github/workflows/release-smoke.yml`) is a
read-only check that runs on manual dispatch and on `v*` release tags, never on
pull requests. On Linux, macOS and Windows it packs the release
(`pnpm run pack:release`) and installs those files with the real install
scripts, not a published GitHub asset. It then asserts that the `ocbox` on
`PATH` reports the version in the checkout's `package.json`, so the smoke cannot
pass on a stale or foreign install. A green run of this workflow does **not**
publish anything.

`scripts/staging-smoke.mjs` then uses the installed command once against staging, in a throwaway
folder: it creates a box, runs a command, edits a file, runs again, brings a file back, and deletes
the box. The deletion happens even after a failure.

The smoke needs the repository secrets `OCB_STAGING_API_URL` and
`OCB_STAGING_CLI_TOKEN`. It fails on its first step when either is missing and
never prints their values.

## Publishing a release

Publication is manual only. **Publish release**
(`.github/workflows/release.yml`) has no automatic trigger — not on a `v*` tag
push, and not when a staging smoke run finishes — so a green check alone can
never publish. Only a maintainer starts it, with `workflow_dispatch`, after
verifying the staging evidence by hand.

Before dispatching, the maintainer must confirm that the external staging check
passed on Linux for the exact commit being released: it builds that commit,
creates a box, runs commands, brings a file back and deletes the box, also after
a failed step. macOS and Windows are not part of it. CI tests those against a
stand-in for the service, and **Published install** tests the released files on
all three systems.

The dispatch takes three inputs:

- `tag` — the existing release tag, `v<major>.<minor>.<patch>` with an optional
  `-prerelease`/`+build` suffix; it must equal `v<package.json version>`.
- `cli_sha` — the full 40-character lowercase hex commit SHA. The workflow
  checks out `refs/tags/<tag>`, peels the tag with
  `refs/tags/<tag>^{commit}` (so an annotated tag is compared by the commit it
  names, not its own object SHA) and refuses the run unless that commit equals
  `cli_sha` and the checked-out `HEAD`.
- `release_check` — a concrete
  `https://github.com/<owner>/<repo>/actions/runs/<numeric-id>` URL for the
  external staging evidence. A run in this repository is refused, so the public
  smoke cannot certify itself.

The publish workflow cannot read the external run's conclusion; it records the
supplied URL in the run summary along with a statement that the maintainer
supplied and verified it. It never asserts that the run passed on its own. The
workflow needs no new repository write token: it authenticates with the
default `GITHUB_TOKEN`, using `contents: write` to create the release and
`actions: write` to start the acceptance workflow below.

Publication dispatches share the `publish-release` concurrency group and do not
cancel one another. Before any build work, the workflow also checks
`gh release view` and refuses an already published tag; duplicates never reach
artifact construction or release creation.

After the release assets are created, the workflow starts **Published install**
(`published-install.yml`) explicitly. It supplies both the exact tag and the
already validated `cli_sha` inputs:

```sh
gh workflow run published-install.yml --ref main \
  --field tag="$RELEASE_TAG" \
  --field cli_sha="$RELEASE_CLI_SHA"
```

A maintainer restarting acceptance by hand must supply both inputs as well.
`RELEASE_CLI_SHA` is the approved source commit that `release.yml` already
validated against the peeled tag and checkout HEAD. Acceptance resolves the
remote tag independently and refuses a missing, different or moved commit.
Its dispatch-only interface is intentional: a release event cannot carry this
explicit approved-SHA attestation. A release created with the default
`GITHUB_TOKEN` does not trigger a workflow through `release: published`, so the
explicit terminal dispatch is the documented post-publication path.

Publishing is therefore not acceptance: a release is accepted only after
all three OS published-install jobs pass against the uploaded assets. That
workflow must be on `main` before this terminal step runs, or the dispatch
fails after the release has already been created. The publish workflow does not
use `repository_dispatch`, so no staging-side process can start an acceptance
run.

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
