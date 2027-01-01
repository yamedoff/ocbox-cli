# ocbox

Edit on your computer, run on another machine.

```sh
ocbox use ssh:me@example.com
ocbox run npm test
```

`ocbox run` finds the files you changed, sends them with the command in one trip, prints the output
as it comes, and returns the command's exit code. The machine can be anything you reach with SSH, a
Docker container, or an [OpenCloudBox](https://opencloudbox.dev) box.

For SSH and Docker you need no account, nothing is installed on the machine, and nothing goes
through a server of ours.

## Install

You need Node.js 22 or newer.

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/yamedoff/ocbox-cli/main/install.ps1 | iex
```

Run the same line again to update. The script checks the download against the release's
`SHA256SUMS` and installs into `~/.ocbox`, or `%LOCALAPPDATA%\ocbox` on Windows. To let npm manage
it instead:

```sh
npm install -g https://github.com/yamedoff/ocbox-cli/releases/download/v0.6.0/ocbox-0.6.0.tgz
```

## Use it

Choose the machine once for a project, or name it each time with `--on`:

```sh
ocbox use ssh:me@example.com        # anything `ssh` accepts, your ~/.ssh/config included
ocbox use docker:my-app             # a running container
ocbox run --on ssh:gpu nvidia-smi
```

Then work:

| | |
| --- | --- |
| `ocbox run <command>` | Send your edits and run a command there |
| `ocbox push <right>` | Send the whole project to a box, with a push right from the service |
| `ocbox pull` | Bring files that changed there back |
| `ocbox ssh` | Open a shell in the project's folder there |
| `ocbox open <port>` | Open a port of a box as a link in your browser |
| `ocbox claude`, `ocbox codex` | Work with an AI agent there, with your own subscription |
| `ocbox mcp` | Give an AI agent on your computer the same commands |

Several words are a program and its arguments. One quoted argument is a shell line:

```sh
ocbox run "npm run build && npm test"
```

The project gets a folder of its own under `~/ocbox` on the machine, or the one you name:
`ssh:me@example.com:/srv/app`.

### What is sent, and what never is

Only files that changed since the last run are sent. Files your `.gitignore` names, `node_modules`,
and secrets such as `.env` and `.dev.vars` files, private keys and Terraform state stay on your
computer.

If a file you changed also changed on the machine, nothing is replaced and the command does not
run. `ocbox pull` brings the machine's changes to you; `--force` takes your side.

### With an AI agent

An agent on your computer can run things on the machine. For Claude Code:

```sh
claude mcp add ocbox -- ocbox mcp
```

The agent can use your boxes and containers. It cannot send your project to a new SSH address: you
choose that one yourself, with `ocbox use`.

Or let the agent itself work on the machine, close to the code and the tests:

```sh
ocbox claude
```

It is installed there if it is missing. Your sign-in stays on your computer: the agent's requests
come back through the connection and leave from here, by way of
[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), which `ocbox` downloads the first time
and runs only while the agent is open. Whether your subscription allows this is between you and its
provider. With `tmux` on the machine, a lost connection comes back to the same session.

### OpenCloudBox boxes

If you have no machine, create one. This is the only part that needs an account:

```sh
ocbox login
ocbox create          # `ocbox create --options` lists what your plan allows
ocbox run npm test
ocbox ls
ocbox stop            # keeps the files, ends the programs
ocbox pause           # keeps the files and the running programs
ocbox rm <box>
```

A box stops by itself when nothing runs in it and starts again when you use it.

## Requirements on the machine

`sh`, `tar`, `gzip`, `awk`, and `sha256sum` or `shasum`: any usual Linux or macOS machine has them.
On your side, `ocbox` uses the `ssh` or `docker` you already have. Windows, macOS and Linux work.

## Add a kind of machine

A target is one small file: how to put files in place and run a command. If the machine has a
shell, it is about fifteen lines. [docs/targets.md](docs/targets.md) has the contract and a complete
example for Kubernetes.

## Build from source

```sh
git clone https://github.com/yamedoff/ocbox-cli.git
cd ocbox-cli
pnpm install --frozen-lockfile
pnpm run pack:release
OCBOX_RELEASE_BASE="$PWD/dist/release" sh install.sh
```

On Windows, set `$env:OCBOX_RELEASE_BASE = "$PWD\dist\release"` and run `.\install.ps1`.

[CONTRIBUTING.md](CONTRIBUTING.md) explains the checks. MIT licensed.
