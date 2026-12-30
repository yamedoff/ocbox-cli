import { spawn } from 'node:child_process'

/** How long a launcher may take to say it handed the address to a browser. */
const WAIT_MS = 5_000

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
 * Starts the default browser on the address and says whether a launcher took it: exit 0 is opened.
 * A launcher that cannot start, exits non-zero or does not exit within five seconds is not.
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
    timer = setTimeout(() => finish(false), WAIT_MS)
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
