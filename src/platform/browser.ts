import { spawn } from 'node:child_process'

/** How long to wait for a launcher that exits non-zero or cannot start. */
const WAIT_MS = 2_000

/** How to start the default browser on an address, without a shell. */
function command(url: string): readonly [string, ...string[]] {
  return process.platform === 'win32'
    ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', url]
}

function launch(url: string): ReturnType<typeof spawn> {
  const [program, ...args] = command(url)
  return spawn(program, args, {
    stdio: 'ignore',
    detached: true,
    windowsHide: true,
    shell: false,
  })
}

/** Best effort: the address is on screen too. No shell sees it. */
export function openBrowser(url: string): void {
  launch(url)
    .on('error', () => {})
    .unref()
}

/**
 * Starts the default browser on the address and says whether a launcher took it. Exit 0, or still
 * running after the wait, is opened: on Linux `xdg-open` keeps running as long as the browser
 * does. Only a launcher that cannot start, or exits non-zero within the wait, is a failure.
 * No shell sees the address.
 */
export function tryOpenBrowser(url: string): Promise<boolean> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn> | undefined
    let timer: NodeJS.Timeout | undefined
    let done = false
    const finish = (opened: boolean): void => {
      if (done) return
      done = true
      if (timer !== undefined) clearTimeout(timer)
      child?.unref()
      resolve(opened)
    }
    timer = setTimeout(() => finish(true), WAIT_MS)
    let started: ReturnType<typeof spawn>
    try {
      started = launch(url)
    } catch {
      finish(false)
      return
    }
    child = started
    started.once('error', () => finish(false))
    started.once('exit', (code) => finish(code === 0))
  })
}
