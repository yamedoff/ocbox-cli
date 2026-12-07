import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const portable = (path) => path.split(sep).join('/')
const sourceName = (root, path) => portable(relative(root, path))

function projectCompilerOptions(root) {
  const configPath = join(root, 'tsconfig.json')
  if (!existsSync(configPath)) {
    return { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext }
  }
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error !== undefined) throw new Error('Unable to read tsconfig.json')
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, root, undefined, configPath)
  if (parsed.errors.length > 0) {
    throw new Error(ts.flattenDiagnosticMessageText(parsed.errors[0].messageText, ' '))
  }
  return parsed.options
}

function matchesPathAlias(specifier, paths) {
  return Object.keys(paths).some((pattern) => {
    const star = pattern.indexOf('*')
    if (star === -1) return specifier === pattern
    return (
      specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1))
    )
  })
}

function potentiallyInternal(specifier, options) {
  return (
    specifier.startsWith('.') ||
    specifier.startsWith('#') ||
    isAbsolute(specifier) ||
    matchesPathAlias(specifier, options.paths ?? {})
  )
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
  const options = projectCompilerOptions(root)
  const sourceRoot = join(root, 'src')
  const paths = readdirSync(sourceRoot, { recursive: true })
    .filter((path) => path.endsWith('.ts'))
    .map((path) => join(sourceRoot, path))
    .sort()
  const files = new Map(paths.map((path) => [resolve(path), path]))
  const graph = new Map(paths.map((path) => [sourceName(root, path), new Set()]))
  const packageBoundaryBypasses = []
  const opaqueDynamicImports = []
  const opaqueRequires = []
  const unresolvedAliases = []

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

    function lineOf(node) {
      return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
    }

    function addEdge(specifier, node, runtime) {
      const line = lineOf(node)
      if (!specifier.startsWith('.') && /(?:^|\/)src(?:\/|$)/.test(specifier)) {
        packageBoundaryBypasses.push({ file, line, specifier })
      }
      if (!runtime) return
      const resolution = ts.resolveModuleName(specifier, path, options, ts.sys).resolvedModule
      const targetPath =
        resolution === undefined ? undefined : files.get(resolve(resolution.resolvedFileName))
      if (targetPath !== undefined) graph.get(file).add(sourceName(root, targetPath))
      else if (resolution === undefined && potentiallyInternal(specifier, options)) {
        unresolvedAliases.push({ file, line, specifier })
      }
    }

    function addRequireEdge(specifiers, node, runtime) {
      const specifier = specifiers.length === 1 ? specifiers[0] : undefined
      if (
        specifier !== undefined &&
        (ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier))
      ) {
        addEdge(specifier.text, node, runtime)
      } else {
        opaqueRequires.push({ file, line: lineOf(node) })
      }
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
        ts.isImportEqualsDeclaration(node) &&
        ts.isExternalModuleReference(node.moduleReference)
      ) {
        addRequireEdge([node.moduleReference.expression], node, !node.isTypeOnly)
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
          opaqueDynamicImports.push({ file, line: lineOf(node) })
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'require'
      ) {
        addRequireEdge(node.arguments, node, true)
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }

  packageBoundaryBypasses.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  opaqueDynamicImports.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  opaqueRequires.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  unresolvedAliases.sort((a, b) => `${a.file}:${a.line}`.localeCompare(`${b.file}:${b.line}`))
  return {
    fileCount: paths.length,
    runtimeEdgeCount: [...graph.values()].reduce((count, targets) => count + targets.size, 0),
    cyclicComponents: cyclicComponents(graph),
    packageBoundaryBypasses,
    opaqueDynamicImports,
    opaqueRequires,
    unresolvedAliases,
  }
}

export function baselineFailures(report, baseline) {
  if (baseline.schemaVersion !== 1) throw new Error('Invalid import-boundary baseline')
  if (baseline.maxima !== undefined) {
    throw new Error('Baseline maxima cannot authorize violations; every count must be zero')
  }
  const counts = {
    cyclicComponents: report.cyclicComponents.length,
    cyclicFiles: new Set(report.cyclicComponents.flatMap((component) => component.files)).size,
    packageBoundaryBypasses: report.packageBoundaryBypasses.length,
    opaqueDynamicImports: report.opaqueDynamicImports.length,
    opaqueRequires: report.opaqueRequires.length,
    unresolvedAliases: report.unresolvedAliases.length,
  }
  return Object.entries(counts).flatMap(([name, count]) =>
    count === 0 ? [] : [`${name}=${count} must be zero`],
  )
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
  for (const opaque of report.opaqueRequires) {
    console.error(`${opaque.file}:${opaque.line}: require needs one static string`)
  }
  for (const unresolved of report.unresolvedAliases) {
    console.error(
      `${unresolved.file}:${unresolved.line}: unresolved internal import ${unresolved.specifier}`,
    )
  }
}

export function checkRepository(root = repositoryRoot) {
  const report = inspectImports(root)
  const baselinePath = join(root, 'scripts/import-boundary-baseline.json')
  const baseline = existsSync(baselinePath)
    ? JSON.parse(readFileSync(baselinePath, 'utf8'))
    : { schemaVersion: 1 }
  return { report, failures: baselineFailures(report, baseline) }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2)
    if (args.length > 0 && (args.length !== 2 || args[0] !== '--root')) {
      throw new Error('Usage: node scripts/check-import-boundaries.mjs [--root DIRECTORY]')
    }
    const root = args.length === 2 ? resolve(args[1]) : repositoryRoot
    const { report, failures } = checkRepository(root)
    const cyclicFiles = new Set(report.cyclicComponents.flatMap((component) => component.files))
      .size
    console.log(
      `Import graph: ${report.fileCount} files, ${report.runtimeEdgeCount} runtime edges, ` +
        `${report.cyclicComponents.length} cyclic components (${cyclicFiles} files), ` +
        `${report.packageBoundaryBypasses.length} package /src/ bypasses, ` +
        `${report.opaqueDynamicImports.length} opaque dynamic imports, ` +
        `${report.opaqueRequires.length} opaque requires, ` +
        `${report.unresolvedAliases.length} unresolved internal imports`,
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
