import { readdir, readFile } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = fileURLToPath(new URL('../..', import.meta.url))
const parityPath = join(root, 'docs/mcp-cli-parity.md')

/** The table under "## The table": its header, separator, and one row per tool. */
const TABLE_HEADER_CELLS = 8

interface TableLine {
  readonly lineNumber: number
  readonly cells: readonly string[]
}

/**
 * Every line of the parity table, split on unescaped pipes with the empty
 * cells before the first pipe and after the last one dropped. Prose lines
 * outside the table and any table with a different header are not returned.
 */
function tableLines(markdown: string): TableLine[] {
  const lines = markdown.split('\n')
  const headerIndex = lines.findIndex(
    (line) =>
      line.startsWith('| MCP tool |') && line.split(/(?<!\\)\|/).length - 2 === TABLE_HEADER_CELLS,
  )
  if (headerIndex === -1) return []
  const result: TableLine[] = []
  for (let index = headerIndex; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (line.trim() === '') break
    result.push({
      lineNumber: index + 1,
      cells: line
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim())
        .slice(1, -1),
    })
  }
  return result
}

/**
 * The hosted MCP registry this table promises to cover (`MCP_TOOLS` /
 * `MCP_TOOL_NAMES` in `apps/api/src/mcp.ts` of the hosted service repository at
 * commit `198213d`). The API repository is not a dependency of this CLI, so the
 * names are mirrored here: the test fails when the table drops one of them or
 * adds a tool the registry does not have. Bump this list when the server's
 * registry changes.
 */
const HOSTED_MCP_TOOLS = [
  'project_list',
  'project_get',
  'project_create',
  'project_delete',
  'environment_list',
  'environment_get',
  'sizes_list',
  'gpu_check',
  'session_create',
  'session_list',
  'session_get',
  'session_start',
  'session_stop',
  'session_destroy',
  'snapshot_create',
  'snapshot_list',
  'snapshot_restore',
  'snapshot_delete',
  'execution_start',
  'execution_get',
  'execution_events',
  'execution_cancel',
  'operation_get',
  'operation_cancel',
  'source_sync_plan',
  'source_sync_apply',
  'source_push_files',
  'source_read_snapshot',
  'billing_get',
] as const

/** Tools this part of the work could not map without new server support. */
const KNOWN_MISSING = new Set<string>()
const VALID_STATUS = /^(same|differs|MISSING)(:|$)/

interface ParityRow {
  readonly tool: string
  readonly command: string
  readonly status: string
}

/** One backticked command in the table, as its oclif command id (`project list`). */
function commandId(reference: string): string | undefined {
  const text = reference.replace(/^`|`$/g, '')
  const match = /^ocbox ([a-z][a-z0-9-]*(?: [a-z][a-z0-9-]*)?)/.exec(text)
  return match?.[1]
}

/**
 * The tool, command and status cells of every table row in the parity map.
 * A row's first cell is the backticked MCP tool name; the last cell starts
 * with the status word. Cells escape a literal pipe as `\|`.
 */
function parityRows(markdown: string): ParityRow[] {
  const rows: ParityRow[] = []
  for (const line of markdown.split('\n')) {
    // Split on unescaped pipes, then drop the empty cells before the first
    // pipe and after the last one.
    const cells = line
      .split(/(?<!\\)\|/)
      .map((cell) => cell.trim())
      .slice(1, -1)
    if (cells.length < 5) continue
    const tool = /^`([a-z][a-z0-9_]*)`$/.exec(cells[0] ?? '')
    if (tool === null) continue
    const status = cells[cells.length - 1] ?? ''
    // A MISSING row describes a proposed command, so its cell is not a
    // promise that the command exists.
    const command = status.startsWith('MISSING') ? null : /`(ocbox [^`]+)`/.exec(cells[1] ?? '')
    rows.push({
      tool: tool[1] ?? '',
      command: command === null ? '' : (commandId(command[1] ?? '') ?? ''),
      status,
    })
  }
  return rows
}

/**
 * Every command the CLI ships, discovered from the source tree the same way
 * oclif does in a build (`src/commands/**`): every file is a command, and a
 * `foo/index.ts` file is the topic command `foo`. This list is what the parity
 * table must name, so a removed or renamed command fails the test.
 */
async function shippedCommands(): Promise<Set<string>> {
  const directory = join(root, 'src', 'commands')
  const files = await readdir(directory, { recursive: true, withFileTypes: true })
  const ids = new Set<string>()
  for (const entry of files) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue
    const path = relative(directory, join(entry.parentPath ?? '', entry.name))
    const id = path
      .replace(/\.ts$/, '')
      .replace(/[\\/]index$/, '')
      .split(/[\\/]/)
      .join(' ')
    ids.add(id)
  }
  return ids
}

/**
 * Every `src/...` citation in the table, as file and inclusive line ranges.
 * A cell may cite several files and several ranges per file, comma-separated.
 */
const CITATION = /`(src\/[^`:]+):(\d+)-(\d+)`/g
const BACKTICK_SRC = /`(src\/[^`]+\.ts)(?::[^`]*)?`/g

/** The number of lines a file has, as a reader sees them. */
async function lineCount(path: string): Promise<number> {
  const contents = await readFile(join(root, path), 'utf8')
  return contents === '' ? 0 : contents.split('\n').length - (contents.endsWith('\n') ? 1 : 0)
}

describe('the parity table is well formed', () => {
  it('gives every row the same number of cells as the header', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const lines = tableLines(markdown)
    // The header and its separator, then one row per hosted MCP tool.
    expect(lines.length).toBeGreaterThanOrEqual(2 + HOSTED_MCP_TOOLS.length)
    const header = lines[0]
    expect(header?.cells).toHaveLength(TABLE_HEADER_CELLS)
    const failures = lines
      .slice(2)
      .filter((line) => line.cells.length !== TABLE_HEADER_CELLS)
      .map(
        (line) =>
          `line ${String(line.lineNumber)}: ${String(line.cells.length)} cells, not ${String(TABLE_HEADER_CELLS)}`,
      )
    expect(failures).toEqual([])
  })

  it('cites code ranges that exist in this repository', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const failures: string[] = []
    const counts = new Map<string, number>()
    for (const line of tableLines(markdown).slice(2)) {
      const text = line.cells.join(' | ')
      // Every `src/...` reference in a table row names an existing file.
      for (const match of text.matchAll(BACKTICK_SRC)) {
        const path = match[1] ?? ''
        if (!counts.has(path)) counts.set(path, await lineCount(path).catch(() => -1))
        const lines = counts.get(path) ?? -1
        if (lines <= 0) failures.push(`line ${String(line.lineNumber)}: ${path} does not exist`)
      }
      // And every cited range lies inside that file, with start <= end.
      for (const match of text.matchAll(CITATION)) {
        const path = match[1] ?? ''
        const start = Number(match[2])
        const end = Number(match[3])
        if (!counts.has(path)) counts.set(path, await lineCount(path).catch(() => -1))
        const lines = counts.get(path) ?? -1
        if (lines <= 0) continue // reported by the file-existence pass above
        if (start < 1 || end > lines || start > end) {
          failures.push(
            `line ${String(line.lineNumber)}: ${path}:${String(start)}-${String(end)} is outside the file (${String(lines)} lines)`,
          )
        }
      }
    }
    expect(failures).toEqual([])
  })
})

describe('MCP-to-CLI parity map', () => {
  it('lists every hosted MCP tool exactly once', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const tools = parityRows(markdown).map((row) => row.tool)
    expect(new Set(tools).size).toBe(tools.length)
    expect([...tools].sort()).toEqual([...HOSTED_MCP_TOOLS].sort())
  })

  it('gives every tool a status and names a shipped command unless it is MISSING', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const rows = parityRows(markdown)
    expect(rows.length).toBe(HOSTED_MCP_TOOLS.length)
    const commands = await shippedCommands()
    const failures: string[] = []
    for (const row of rows) {
      if (!VALID_STATUS.test(row.status)) failures.push(`${row.tool}: bad status ${row.status}`)
      if (row.status.startsWith('MISSING')) {
        if (!KNOWN_MISSING.has(row.tool)) failures.push(`${row.tool}: unexpected MISSING`)
        if (row.command !== '')
          failures.push(`${row.tool}: MISSING row names a command (${row.command})`)
        continue
      }
      if (KNOWN_MISSING.has(row.tool)) failures.push(`${row.tool}: still MISSING`)
      if (row.command === '') {
        failures.push(`${row.tool}: no CLI command named`)
        continue
      }
      if (!commands.has(row.command)) {
        failures.push(`${row.tool}: command not shipped: ocbox ${row.command}`)
      }
    }
    expect(failures).toEqual([])
  })

  it('names only CLI commands that exist, so a removed or renamed one fails', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const commands = await shippedCommands()
    expect(commands.size).toBeGreaterThan(40)
    // Only the table's command cells promise a command exists; prose and the
    // gap list's proposed commands are not promises.
    const promised = parityRows(markdown)
      .map((row) => row.command)
      .filter((id) => id !== '')
    expect(promised.length).toBeGreaterThan(25)
    const missing = [...new Set(promised.filter((id) => !commands.has(id)))]
    expect(missing).toEqual([])
  })

  it('pins the commands this parity work added or changed', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const rows = parityRows(markdown)
    const rowFor = (tool: string) => rows.find((row) => row.tool === tool)
    expect(rowFor('execution_events')?.command).toBe('execution events')
    expect(rowFor('source_push_files')?.command).toBe('sync push')
    expect(rowFor('source_push_files')?.status).toMatch(/^differs/)
    expect(rowFor('project_list')?.status).toBe('same')
    expect(rowFor('project_delete')?.status).toBe('same')
    expect(markdown).toContain('--order newest\\|oldest')
  })

  it('maps billing_get to the command that reads GET /v1/billing', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const rows = parityRows(markdown)
    const row = rows.find((candidate) => candidate.tool === 'billing_get')
    expect(row?.command).toBe('wallet get')
    expect(row?.status).toMatch(/^differs/)
  })

  it('counts the statuses the table actually has', async () => {
    const markdown = await readFile(parityPath, 'utf8')
    const rows = parityRows(markdown)
    const count = (status: string) =>
      rows.filter((row) => row.status.split(':')[0]?.trim() === status).length
    const counts = `Counts: ${String(count('same'))} \`same\`, ${String(count('differs'))} \`differs\`, ${String(count('MISSING'))} \`MISSING\`, out of ${String(rows.length)} tools.`
    expect(markdown).toContain(counts)
  })
})
