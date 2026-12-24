import { basename } from 'node:path'
import { Api } from '../account/api.js'
import { type BoxSize, createBox, deleteBox, listBoxes, listSizes } from '../account/boxes.js'
import { closeConnections } from '../account/http.js'
import { chooseMachine, chosenMachine } from '../project/chosen.js'
import { parseOptions, UsageError } from './options.js'
import { currentProject, note } from './project.js'

export const CREATE_HELP = `Create an OpenCloudBox box and use it for this project

Usage: ocbox create [--size <size>] [--sizes]

  --size <size>   one of the sizes below; the plan's usual size when left out
  --sizes         list the sizes you can create, with their price

A box stops by itself when nothing runs in it, and starts again when you use it.
`

export const LS_HELP = `List your OpenCloudBox boxes

Usage: ocbox ls

The box this project uses is marked with a star.
`

export const RM_HELP = `Delete an OpenCloudBox box and everything in it

Usage: ocbox rm <box>
`

function connect(): Api {
  const api = new Api(process.env)
  api.prepare()
  return api
}

function table(rows: readonly (readonly string[])[]): string {
  const widths = (rows[0] ?? []).map((_, at) =>
    Math.max(...rows.map((row) => (row[at] ?? '').length)),
  )
  return rows
    .map((row) => `${row.map((cell, at) => cell.padEnd(widths[at] ?? 0)).join('  ')}`.trimEnd())
    .map((line) => `${line}\n`)
    .join('')
}

function sizeRow({ id, cpuMillicores, memoryBytes, gpuType, gpuCount, price }: BoxSize): string[] {
  return [
    id,
    `${cpuMillicores / 1000} CPU`,
    `${Math.round(memoryBytes / 1024 ** 3)} GB`,
    gpuType === null ? '' : `${gpuCount} ${gpuType}`,
    `$${(price.microUsdPerHour / 1e6).toFixed(3)} an hour`,
  ]
}

export async function create(args: readonly string[], signal: AbortSignal): Promise<number> {
  const { values, switches, rest } = parseOptions(args, { values: ['size'], switches: ['sizes'] })
  if (rest.length > 0) throw new UsageError(`ocbox create does not take \`${rest[0]}\``)
  const api = connect()
  try {
    if (switches.has('sizes')) {
      process.stdout.write(table((await listSizes(api, signal)).map(sizeRow)))
      return 0
    }
    const { root, state } = currentProject()
    const size = values['size']
    const box = await createBox(api, {
      project: basename(root),
      spec: size === undefined ? {} : { sizeId: size },
      signal,
    })
    chooseMachine(state, `box:${box}`)
    process.stdout.write(`${box}\n`)
    note('the box is ready, and this project now runs on it')
    return 0
  } finally {
    closeConnections()
  }
}

export async function ls(args: readonly string[], signal: AbortSignal): Promise<number> {
  parseOptions(args, {})
  const api = connect()
  try {
    const boxes = await listBoxes(api, signal)
    let current: string | undefined
    try {
      current = chosenMachine(currentProject().state)
    } catch {
      // Not in a project: there is no box to mark.
    }
    if (boxes.length === 0) note('you have no boxes')
    process.stdout.write(
      table(
        boxes.map(({ id, normalizedState, effectiveSpec, createdAt }) => [
          current === `box:${id}` ? '*' : ' ',
          id,
          normalizedState,
          effectiveSpec?.sizeId ?? '',
          createdAt.slice(0, 16).replace('T', ' '),
        ]),
      ),
    )
    return 0
  } finally {
    closeConnections()
  }
}

export async function rm(args: readonly string[], signal: AbortSignal): Promise<number> {
  const [name, ...more] = parseOptions(args, {}).rest
  // Deleting cannot be undone, so the box is always named, never guessed.
  if (name === undefined || more.length > 0) throw new UsageError('Name the box to delete')
  const box = name.replace(/^box:/u, '')
  if (!/^[A-Za-z0-9_-]+$/u.test(box)) throw new UsageError(`\`${name}\` is not a box`)
  try {
    await deleteBox(connect(), box, signal)
  } finally {
    closeConnections()
  }
  try {
    const { state } = currentProject()
    if (chosenMachine(state) === `box:${box}`) chooseMachine(state, undefined)
  } catch {
    // Not in a project: nothing here pointed at the box.
  }
  return 0
}
