import { accessSync, constants, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const portable = (path) => path.split(sep).join('/')
const narrationFiles = new Set([
  'test/platform/shell-quote.test.ts',
  'test/release/install-boundary.test.ts',
  'test/security/redaction-field-path.test.ts',
  'test/sync/push-files-boundary.test.ts',
  'test/sync/size-units.test.ts',
])
const commandFiles = new Set([
  'src/cli/views.ts',
  'src/commands/ls.ts',
  'src/commands/agent/adapter-flags.ts',
  'src/commands/agent/doctor.ts',
  'src/commands/agent/hook.ts',
  'src/commands/agent/remove.ts',
  'src/commands/agent/setup.ts',
])
const narrationPattern =
  /\b(?:cli#\d+|mega\s+fix|finding\s*#\d+|wave\s+[a-z0-9][a-z0-9-]*|integrated-review|final-review)\b/i

function scopedSource(file) {
  if (file === 'src/agents/codex/legacy.ts') return false
  return (
    file.startsWith('src/agents/') ||
    file === 'src/security/redaction.ts' ||
    file.startsWith('src/security/redaction/') ||
    commandFiles.has(file)
  )
}

function requireDirectory(path) {
  if (!statSync(path).isDirectory()) throw new Error(`${path}: expected a readable directory`)
  accessSync(path, constants.R_OK | constants.X_OK)
}

function requireFile(path) {
  if (!statSync(path).isFile()) throw new Error(`${path}: expected a readable file`)
  accessSync(path, constants.R_OK)
}

function filesUnder(root, directory, prefix) {
  const absolute = join(root, directory)
  requireDirectory(absolute)
  return readdirSync(absolute, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => `${prefix}/${portable(relative(absolute, join(entry.parentPath, entry.name)))}`)
}

function unwrapType(type) {
  let current = type
  while (ts.isParenthesizedTypeNode(current)) current = current.type
  return current
}

function unknownRecord(type) {
  const unwrapped = unwrapType(type)
  if (!ts.isTypeReferenceNode(unwrapped) || unwrapped.typeName.getText() !== 'Record') return false
  const args = unwrapped.typeArguments ?? []
  return (
    args.length === 2 &&
    args[0].kind === ts.SyntaxKind.StringKeyword &&
    args[1].kind === ts.SyntaxKind.UnknownKeyword
  )
}

function unwrap(expression) {
  let current = expression
  while (ts.isParenthesizedExpression(current)) current = current.expression
  return current
}

function assertion(node) {
  return ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
}

function unknownType(type) {
  return unwrapType(type).kind === ts.SyntaxKind.UnknownKeyword
}

function inspectFile(root, file) {
  const path = join(root, file)
  requireFile(path)
  const text = readFileSync(path, 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  if (source.parseDiagnostics.length > 0) throw new Error(`${file}: TypeScript parse failed`)
  const violations = []
  const location = (position) => source.getLineAndCharacterOfPosition(position).line + 1
  const add = (rule, node) => violations.push({ file, line: location(node.getStart(source)), rule })
  if (scopedSource(file)) {
    const visit = (node) => {
      if (unknownRecord(node)) add('broad-record', node)
      if (assertion(node)) {
        const inner = unwrap(node.expression)
        if (assertion(inner) && unknownType(inner.type)) add('double-assertion', node)
      }
      if (ts.isCatchClause(node) && node.block.statements.length === 0) add('empty-catch', node)
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  if (scopedSource(file) || narrationFiles.has(file)) {
    const scanner = ts.createScanner(
      ts.ScriptTarget.Latest,
      false,
      ts.LanguageVariant.Standard,
      text,
    )
    for (
      let token = scanner.scan();
      token !== ts.SyntaxKind.EndOfFileToken;
      token = scanner.scan()
    ) {
      if (
        token === ts.SyntaxKind.SingleLineCommentTrivia ||
        token === ts.SyntaxKind.MultiLineCommentTrivia
      ) {
        const comment = scanner.getTokenText()
        if (narrationPattern.test(comment)) {
          violations.push({ file, line: location(scanner.getTokenPos()), rule: 'ticket-narration' })
        }
      }
    }
  }
  return violations
}

export function inspectSourceHygiene(root = repositoryRoot) {
  const absoluteRoot = resolve(root)
  requireDirectory(absoluteRoot)
  const discovered = filesUnder(absoluteRoot, 'src', 'src')
  if (discovered.length === 0) {
    throw new Error(`${join(absoluteRoot, 'src')}: expected TypeScript source files`)
  }
  return [...discovered, ...narrationFiles]
    .sort()
    .flatMap((file) => inspectFile(absoluteRoot, file))
}

function main() {
  const args = process.argv.slice(2)
  const valid =
    args.length === 0 || (args.length === 2 && args[0] === '--root' && args[1].trim().length > 0)
  if (!valid) throw new Error('Usage: node scripts/check-source-hygiene.mjs [--root <directory>]')
  const root = args.length === 2 ? resolve(args[1]) : repositoryRoot
  const violations = inspectSourceHygiene(root)
  for (const violation of violations) {
    console.error(`${violation.file}:${violation.line}: ${violation.rule}`)
  }
  if (violations.length > 0) process.exitCode = 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main()
  } catch (error) {
    console.error(
      `Source hygiene failed: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exitCode = 1
  }
}
