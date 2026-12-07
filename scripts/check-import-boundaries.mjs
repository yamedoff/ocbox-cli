import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const portable = (path) => path.split(sep).join('/')
const sourceName = (root, path) => portable(relative(root, path))

function resolveSource(files, from, specifier) {
  if (!specifier.startsWith('.')) return undefined
  const base = resolve(dirname(from), specifier)
  const candidates = [base.replace(/\.js$/, '.ts'), `${base}.ts`, join(base, 'index.ts')]
  return candidates.find((candidate) => files.has(candidate))
}

function isRuntimeImport(declaration) {
  const clause = declaration.importClause
  if (clause === undefined) return true
  if (clause.isTypeOnly) return false
  if (clause.name !== undefined || clause.namedBindings === undefined) return true
  return !(
    ts.isNamedImports(clause.namedBindings) &&
    clause.namedBindings.elements.length > 0 &&
    clause.namedBindings.elements.every((element) => element.isTypeOnly)
  )
}

function isRuntimeExport(declaration) {
  if (declaration.isTypeOnly) return false
  return !(
    declaration.exportClause !== undefined &&
    ts.isNamedExports(declaration.exportClause) &&
    declaration.exportClause.elements.length > 0 &&
    declaration.exportClause.elements.every((element) => element.isTypeOnly)
  )
}

function cyclicComponents(graph) {
  let nextIndex = 0
  const indexes = new Map()
  const lowlinks = new Map()
  const stack = []
  const stacked = new Set()
  const components = []

  function visit(file) {
    indexes.set(file, nextIndex)
    lowlinks.set(file, nextIndex)
    nextIndex += 1
    stack.push(file)
    stacked.add(file)
    for (const target of graph.get(file) ?? []) {
      if (!indexes.has(target)) {
        visit(target)
        lowlinks.set(file, Math.min(lowlinks.get(file), lowlinks.get(target)))
      } else if (stacked.has(target)) {
        lowlinks.set(file, Math.min(lowlinks.get(file), indexes.get(target)))
      }
    }
    if (lowlinks.get(file) !== indexes.get(file)) return
    const files = []
    for (let member = stack.pop(); member !== file; member = stack.pop()) {
      stacked.delete(member)
      files.push(member)
    }
    stacked.delete(file)
    files.push(file)
    if (files.length === 1 && !graph.get(file)?.has(file)) return
    const members = new Set(files)
    const edges = []
    for (const from of files) {
      for (const to of graph.get(from) ?? []) {
        if (members.has(to)) edges.push({ from, to })
      }
    }
    components.push({
      files: files.sort(),
      edges: edges.sort((a, b) => `${a.from}${a.to}`.localeCompare(`${b.from}${b.to}`)),
    })
  }

  for (const file of [...graph.keys()].sort()) if (!indexes.has(file)) visit(file)
  return components.sort((a, b) => a.files[0].localeCompare(b.files[0]))
}

/** Parses every production TypeScript module without adding graph tooling. */
export function inspectImports(root = repositoryRoot) {
  const sourceRoot = join(root, 'src')
  const paths = readdirSync(sourceRoot, { recursive: true })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => join(sourceRoot, path))
    .sort()
  const files = new Set(paths)
  const graph = new Map(paths.map((path) => [sourceName(root, path), new Set()]))
  const packageBoundaryBypasses = []
  const opaqueDynamicImports = []

  for (const path of paths) {
    const file = sourceName(root, path)
    const source = ts.createSourceFile(
      file,
      readFileSync(path, 'utf8'),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    )
    if (source.parseDiagnostics.length > 0) {
      throw new Error(`${file}: TypeScript parse failed`)
    }

    function addEdge(specifier, node, runtime) {
      const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
      if (!specifier.startsWith('.') && /(?:^|\/)src(?:\/|$)/.test(specifier)) {
        packageBoundaryBypasses.push({ file, line, specifier })
      }
      if (!runtime) return
      const targetPath = resolveSource(files, path, specifier)
      if (targetPath !== undefined) graph.get(file).add(sourceName(root, targetPath))
    }

    function visit(node) {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        addEdge(node.moduleSpecifier.text, node, isRuntimeImport(node))
      } else if (
        ts.isExportDeclaration(node) &&
        node.moduleSpecifier !== undefined &&
        ts.isStringLiteral(node.moduleSpecifier)
      ) {
        addEdge(node.moduleSpecifier.text, node, isRuntimeExport(node))
      } else if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) {
        const argument = node.arguments[0]
        if (
          argument !== undefined &&
          (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
        ) {
          addEdge(argument.text, node, true)
        } else {
          const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
          opaqueDynamicImports.push({ file, line })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  packageBoundaryBypasses.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  opaqueDynamicImports.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  return {
    fileCount: paths.length,
    runtimeEdgeCount: [...graph.values()].reduce((count, targets) => count + targets.size, 0),
    cyclicComponents: cyclicComponents(graph),
    packageBoundaryBypasses,
    opaqueDynamicImports,
  }
}

export function baselineFailures(report, baseline) {
  if (baseline.schemaVersion !== 1 || baseline.maxima === undefined) {
    throw new Error('Invalid import-boundary baseline')
  }
  const counts = {
    cyclicComponents: report.cyclicComponents.length,
    cyclicFiles: new Set(report.cyclicComponents.flatMap((component) => component.files)).size,
    packageBoundaryBypasses: report.packageBoundaryBypasses.length,
    opaqueDynamicImports: report.opaqueDynamicImports.length,
  }
  return Object.entries(counts).flatMap(([name, count]) => {
    const maximum = baseline.maxima[name]
    if (!Number.isSafeInteger(maximum) || maximum < 0 || count > maximum) {
      return [`${name}=${count} exceeds baseline ${String(maximum)}`]
    }
    return []
  })
}

function printFailures(report, failures) {
  for (const failure of failures) console.error(failure)
  for (const component of report.cyclicComponents) {
    console.error(`Runtime cycle component (${component.files.length} files):`)
    for (const edge of component.edges) console.error(`  ${edge.from} -> ${edge.to}`)
  }
  for (const bypass of report.packageBoundaryBypasses) {
    console.error(`${bypass.file}:${bypass.line}: package /src/ bypass ${bypass.specifier}`)
  }
  for (const dynamic of report.opaqueDynamicImports) {
    console.error(`${dynamic.file}:${dynamic.line}: dynamic import needs a static string`)
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = inspectImports()
    const baseline = JSON.parse(
      readFileSync(join(repositoryRoot, 'scripts/import-boundary-baseline.json'), 'utf8'),
    )
    const failures = baselineFailures(report, baseline)
    const cyclicFiles = new Set(report.cyclicComponents.flatMap((component) => component.files))
      .size
    console.log(
      `Import graph: ${report.fileCount} files, ${report.runtimeEdgeCount} runtime edges, ` +
        `${report.cyclicComponents.length} cyclic components (${cyclicFiles} files), ` +
        `${report.packageBoundaryBypasses.length} package /src/ bypasses`,
    )
    if (failures.length > 0) {
      printFailures(report, failures)
      process.exitCode = 1
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Import-boundary check failed')
    process.exitCode = 1
  }
}
