import { describe, expect, it } from 'vitest'
import { isInsideDirectory } from '../../src/release/install.js'

/**
 * Install path containment (Mega Fix 1C-2, finding #25).
 *
 * The running package root must be a true ancestor of the running module, by
 * path-segment semantics rather than a string prefix. A sibling whose name
 * merely starts with the root (`/opt/ocbox-old` beside `/opt/ocbox`) is not
 * inside it, and the root itself is not a descendant of itself.
 *
 * The helper reads `process.platform` to choose separator and case rules, so
 * the POSIX cases run everywhere with POSIX-shaped inputs and the Windows
 * cases are asserted through `win32`-shaped inputs only on Windows. Every case
 * here is a pure string comparison: no filesystem is read or written.
 */
const isWindows = process.platform === 'win32'

describe('isInsideDirectory uses path-segment semantics', () => {
  it('accepts a true descendant', () => {
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox/lib/node_modules/opencloudbox')).toBe(true)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox/dist/index.js')).toBe(true)
  })

  it('refuses the directory itself', () => {
    // The running module is a file inside the package, never the package root.
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox')).toBe(false)
  })

  it('refuses a sibling whose name merely starts with the root', () => {
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox-old/dist/index.js')).toBe(false)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox2/dist/index.js')).toBe(false)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox.bak/dist/index.js')).toBe(false)
  })

  it('refuses a parent and a traversal escape', () => {
    expect(isInsideDirectory('/opt/ocbox', '/opt')).toBe(false)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox/../other/index.js')).toBe(false)
    expect(isInsideDirectory('/opt/ocbox', '/etc/passwd')).toBe(false)
  })

  it('normalizes trailing separators, `.` segments and doubled separators', () => {
    expect(isInsideDirectory('/opt/ocbox/', '/opt/ocbox/dist/index.js')).toBe(true)
    expect(isInsideDirectory('/opt/./ocbox', '/opt/ocbox/dist/index.js')).toBe(true)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox//dist/index.js')).toBe(true)
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox/./dist/index.js')).toBe(true)
  })

  it('keeps a name that merely contains `..` inside the root', () => {
    // `..foo` is an ordinary name, not a traversal segment.
    expect(isInsideDirectory('/opt/ocbox', '/opt/ocbox/..foo/index.js')).toBe(true)
  })

  it('treats a relative candidate as outside an absolute root', () => {
    expect(isInsideDirectory('/opt/ocbox', 'dist/index.js')).toBe(false)
  })
})

describe.runIf(isWindows)('Windows path containment', () => {
  it('accepts a true descendant and refuses a sibling lookalike', () => {
    expect(
      isInsideDirectory(
        'C:\\Users\\Ada\\AppData\\Local\\ocbox',
        'C:\\Users\\Ada\\AppData\\Local\\ocbox\\lib\\node_modules\\opencloudbox\\dist\\index.js',
      ),
    ).toBe(true)
    expect(
      isInsideDirectory(
        'C:\\Users\\Ada\\AppData\\Local\\ocbox',
        'C:\\Users\\Ada\\AppData\\Local\\ocbox-old\\dist\\index.js',
      ),
    ).toBe(false)
  })

  it('folds case, as the Windows filesystem does', () => {
    expect(
      isInsideDirectory('C:\\Users\\Ada\\ocbox', 'c:\\users\\ada\\ocbox\\dist\\index.js'),
    ).toBe(true)
  })

  it('refuses another drive', () => {
    expect(isInsideDirectory('C:\\ocbox', 'D:\\ocbox\\dist\\index.js')).toBe(false)
  })
})
