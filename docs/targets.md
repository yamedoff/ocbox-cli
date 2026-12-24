# Adding a place to run

`ocbox run` works in two halves. The core finds what changed in your project. A *target* carries
those changes to a machine and runs the command there. SSH, Docker and OpenCloudBox boxes are
targets, and none of them is special.

The whole contract is [`src/targets/contract.ts`](../src/targets/contract.ts):

| Part | What it does |
| --- | --- |
| `OpenTarget(address, context)` | Opens the machine that the text after `name:` means. It does not wait for the network. |
| `machine.id` | A stable name for the machine and folder. What was sent is remembered under it. |
| `machine.run(request)` | Puts the changes in place, runs the command, passes its output on, returns the exit code. |
| `machine.read(choose)` | Lists the files on the machine with their hashes and returns the ones the core chooses. |
| `machine.connect(command, how)` | Optional. How to start a shell there, for `ocbox ssh`, `claude` and `codex`. |
| `machine.close()` | Lets go of connections. |

Two rules keep people's work safe:

1. Compare every file with its `base` before writing any. If one holds something else, write
   nothing, run nothing, and return `refused` with the paths.
2. Call `applied()` when the files are in place, before the first output.

## If the machine has a shell

`ShellMachine` does all of that for anything that can start `sh`: say how to start one shell line.
This is a complete target for Kubernetes:

```ts
// src/targets/kubernetes.ts
import type { OpenTarget } from './contract.js'
import { ownFolder } from './own-folder.js'
import { ShellMachine } from './shell-machine.js'

/** `pod:my-pod` */
export const openPod: OpenTarget = async (pod, { root }) => {
  const folder = ownFolder(root)
  return new ShellMachine({
    id: `pod:${pod}:${folder}`,
    label: `Pod ${pod}`,
    folder,
    start: (shellLine, terminal) => ({
      program: 'kubectl',
      args: ['exec', terminal ? '-it' : '-i', pod, '--', 'sh', '-c', shellLine],
    }),
  })
}
```

Then add one line to the list in [`src/targets/open.ts`](../src/targets/open.ts):

```ts
pod: async () => (await import('./kubernetes.js')).openPod,
```

The machine needs `sh`, `tar`, `gzip`, `awk` and `sha256sum` or `shasum`. Nothing is installed on
it. `test/core/machine.test.ts` runs the same checks against every shell it finds; point it at
yours to see that it behaves.
