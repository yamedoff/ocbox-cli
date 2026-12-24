import { closeSync, openSync, rmSync, statSync } from 'node:fs'

/**
 * Takes a lock that other `ocbox` processes respect, or returns false. A lock older than
 * `staleMs` belongs to a process that died.
 */
export function tryLock(path: string, staleMs: number): boolean {
  try {
    closeSync(openSync(path, 'wx', 0o600))
    return true
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    // Windows answers EPERM while another process is deleting the lock.
    if (code !== 'EEXIST' && code !== 'EPERM') throw error
    const taken = statSync(path, { throwIfNoEntry: false })?.mtimeMs
    if (taken !== undefined && Date.now() - taken > staleMs) rmSync(path, { force: true })
    return false
  }
}

export function unlock(path: string): void {
  rmSync(path, { force: true })
}
