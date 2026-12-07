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

function unwrapExpression(expression) {
  let current = expression
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isTypeAssertionExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression
  }
  return current
}

function staticPropertyName(node) {
  if (ts.isPropertyAccessExpression(node)) return node.name.text
  if (
    ts.isElementAccessExpression(node) &&
    (ts.isStringLiteral(node.argumentExpression) ||
      ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))
  ) {
    return node.argumentExpression.text
  }
  return undefined
}

function bindingNames(name, names = []) {
  if (ts.isIdentifier(name)) names.push(name)
  else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) bindingNames(element.name, names)
    }
  }
  return names
}

function hasDeclareModifier(node) {
  return (
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) ??
      false)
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

    function addEdge(specifier, node, runtime, resolvePath = runtime) {
      const line = lineOf(node)
      if (!specifier.startsWith('.') && /(?:^|\/)src(?:\/|$)/.test(specifier)) {
        packageBoundaryBypasses.push({ file, line, specifier })
      }
      if (!resolvePath) return
      const resolution = ts.resolveModuleName(specifier, path, options, ts.sys).resolvedModule
      const targetPath =
        resolution === undefined ? undefined : files.get(resolve(resolution.resolvedFileName))
      if (targetPath !== undefined) {
        if (runtime) graph.get(file).add(sourceName(root, targetPath))
      } else if (resolution === undefined && potentiallyInternal(specifier, options)) {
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

    const newScope = (parent, functionBoundary = false) => {
      const scope = { parent, bindings: new Map(), functionScope: undefined }
      scope.functionScope = functionBoundary ? scope : parent.functionScope
      return scope
    }
    const scopeByNode = new Map()
    const aliasCandidates = []
    const initializedAliases = new Set()
    const handledReferences = new Set()

    function bind(scope, name, kind) {
      scope.bindings.set(name.text, kind)
    }

    function bindPattern(scope, name, kind = 'other') {
      for (const identifier of bindingNames(name)) bind(scope, identifier, kind)
    }

    function bindingAt(name, scope) {
      for (let current = scope; current !== undefined; current = current.parent) {
        const binding = current.bindings.get(name)
        if (binding !== undefined) return binding
      }
      return undefined
    }

    function requireReference(expression, scope) {
      const target = unwrapExpression(expression)
      if (!ts.isIdentifier(target)) return undefined
      const binding = bindingAt(target.text, scope)
      if (binding === 'require') return target
      if (target.text === 'require' && binding === undefined) return target
      return undefined
    }

    function createRequireReference(expression, scope) {
      const target = unwrapExpression(expression)
      if (ts.isIdentifier(target) && bindingAt(target.text, scope) === 'createRequire') {
        return target
      }
      if (
        (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) &&
        staticPropertyName(target) === 'createRequire'
      ) {
        const container = unwrapExpression(target.expression)
        if (ts.isIdentifier(container) && bindingAt(container.text, scope) === 'moduleNamespace') {
          return target
        }
      }
      return undefined
    }

    function createsScope(node) {
      return (
        ts.isSourceFile(node) ||
        ts.isBlock(node) ||
        ts.isModuleBlock(node) ||
        ts.isCaseBlock(node) ||
        ts.isFunctionLike(node) ||
        ts.isForStatement(node) ||
        ts.isForInStatement(node) ||
        ts.isForOfStatement(node) ||
        ts.isCatchClause(node) ||
        ts.isClassStaticBlockDeclaration(node)
      )
    }

    function collectScopes(node, outerScope) {
      const functionBoundary =
        ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isClassStaticBlockDeclaration(node)
      const scope = createsScope(node) ? newScope(outerScope, functionBoundary) : outerScope
      scopeByNode.set(node, scope)

      if (ts.isVariableDeclaration(node)) {
        const declarationList = ts.isVariableDeclarationList(node.parent)
        const declarationScope =
          declarationList && (node.parent.flags & ts.NodeFlags.BlockScoped) === 0
            ? scope.functionScope
            : scope
        const ambient =
          declarationList &&
          ts.isVariableStatement(node.parent.parent) &&
          hasDeclareModifier(node.parent.parent)
        if (!ambient) bindPattern(declarationScope, node.name)
        if (ts.isIdentifier(node.name) && node.initializer !== undefined && !ambient) {
          aliasCandidates.push({ declaration: node, scope: declarationScope })
        }
      } else if (ts.isParameter(node) || ts.isBindingElement(node)) {
        bindPattern(scope, node.name)
      } else if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) {
        if (node.name !== undefined && !hasDeclareModifier(node)) {
          bind(outerScope, node.name, 'other')
        }
      } else if (ts.isFunctionExpression(node) || ts.isClassExpression(node)) {
        if (node.name !== undefined) bind(scope, node.name, 'other')
      } else if (ts.isEnumDeclaration(node) && !hasDeclareModifier(node)) {
        bind(outerScope, node.name, 'other')
      } else if (ts.isImportEqualsDeclaration(node)) {
        const moduleNamespace =
          !node.isTypeOnly &&
          ts.isExternalModuleReference(node.moduleReference) &&
          ts.isStringLiteral(node.moduleReference.expression) &&
          (node.moduleReference.expression.text === 'node:module' ||
            node.moduleReference.expression.text === 'module')
        bind(outerScope, node.name, moduleNamespace ? 'moduleNamespace' : 'other')
      } else if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        const moduleNamespace =
          node.moduleSpecifier.text === 'node:module' || node.moduleSpecifier.text === 'module'
        if (clause?.name !== undefined) {
          bind(
            outerScope,
            clause.name,
            moduleNamespace && !clause.isTypeOnly ? 'moduleNamespace' : 'other',
          )
        }
        if (clause?.namedBindings !== undefined) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            bind(
              outerScope,
              clause.namedBindings.name,
              moduleNamespace && !clause.isTypeOnly ? 'moduleNamespace' : 'other',
            )
          } else {
            for (const element of clause.namedBindings.elements) {
              const factory =
                moduleNamespace &&
                !clause.isTypeOnly &&
                !element.isTypeOnly &&
                (element.propertyName?.text ?? element.name.text) === 'createRequire'
              bind(outerScope, element.name, factory ? 'createRequire' : 'other')
            }
          }
        }
      }

      ts.forEachChild(node, (child) => collectScopes(child, scope))
    }
    collectScopes(source, undefined)

    for (const candidate of aliasCandidates) {
      const initializer = unwrapExpression(candidate.declaration.initializer)
      const scope = scopeByNode.get(initializer)
      if (!ts.isCallExpression(initializer)) continue
      if (createRequireReference(initializer.expression, scope) === undefined) continue
      bind(candidate.scope, candidate.declaration.name, 'require')
      initializedAliases.add(initializer)
    }

    function addOpaque(node) {
      opaqueRequires.push({ file, line: lineOf(node) })
    }

    function addResolveEdge(args, node) {
      const specifier = args.length === 1 ? unwrapExpression(args[0]) : undefined
      if (
        specifier !== undefined &&
        (ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier))
      ) {
        addEdge(specifier.text, node, false, true)
      } else {
        addOpaque(node)
      }
    }

    function checkCreateRequireCall(node, scope) {
      const reference = createRequireReference(node.expression, scope)
      if (reference === undefined) return false
      handledReferences.add(reference)
      const filename = node.arguments.length === 1 ? unwrapExpression(node.arguments[0]) : undefined
      const importMetaUrl =
        filename !== undefined &&
        ts.isPropertyAccessExpression(filename) &&
        filename.name.text === 'url' &&
        ts.isMetaProperty(filename.expression) &&
        filename.expression.keywordToken === ts.SyntaxKind.ImportKeyword &&
        filename.expression.name.text === 'meta'
      const literalFilename =
        filename !== undefined &&
        (ts.isStringLiteral(filename) || ts.isNoSubstitutionTemplateLiteral(filename))
      if (!importMetaUrl && !literalFilename) addOpaque(node)
      return importMetaUrl || literalFilename
    }

    function inspectCall(node) {
      const scope = scopeByNode.get(node)
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0]
        if (
          argument !== undefined &&
          (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
        ) {
          addEdge(argument.text, node, true)
        } else {
          opaqueDynamicImports.push({ file, line: lineOf(node) })
        }
        return
      }

      const callee = unwrapExpression(node.expression)
      if (ts.isCallExpression(callee)) {
        const factoryScope = scopeByNode.get(callee)
        if (createRequireReference(callee.expression, factoryScope) !== undefined) {
          initializedAliases.add(callee)
          checkCreateRequireCall(callee, factoryScope)
          addRequireEdge(node.arguments, node, true)
        }
        return
      }

      const directRequire = requireReference(callee, scope)
      if (directRequire !== undefined) {
        handledReferences.add(directRequire)
        addRequireEdge(node.arguments, node, true)
        return
      }

      if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) {
        const method = staticPropertyName(callee)
        const target = unwrapExpression(callee.expression)
        let receiver
        if (ts.isCallExpression(target)) {
          const factoryScope = scopeByNode.get(target)
          if (createRequireReference(target.expression, factoryScope) !== undefined) {
            receiver = target
            initializedAliases.add(target)
            checkCreateRequireCall(target, factoryScope)
          }
        } else {
          receiver = requireReference(target, scope)
        }
        if (receiver !== undefined) {
          if (!ts.isCallExpression(receiver)) handledReferences.add(receiver)
          if (method === 'call') addRequireEdge(node.arguments.slice(1), node, true)
          else if (method === 'apply') {
            const args =
              node.arguments.length === 2 ? unwrapExpression(node.arguments[1]) : undefined
            if (
              args !== undefined &&
              ts.isArrayLiteralExpression(args) &&
              args.elements.every((element) => !ts.isSpreadElement(element))
            ) {
              addRequireEdge(args.elements, node, true)
            } else {
              addOpaque(node)
            }
          } else if (method === 'resolve') addResolveEdge(node.arguments, node)
          else addOpaque(node)
          return
        }
      }

      if (createRequireReference(node.expression, scope) !== undefined) {
        const knownAlias = initializedAliases.has(node)
        const validFactory = checkCreateRequireCall(node, scope)
        if (!knownAlias && validFactory) addOpaque(node)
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
      } else if (ts.isCallExpression(node)) {
        inspectCall(node)
      } else if (ts.isNewExpression(node)) {
        const reference = requireReference(node.expression, scopeByNode.get(node))
        if (reference !== undefined) {
          handledReferences.add(reference)
          addOpaque(node)
        }
      } else if (ts.isExpression(node)) {
        const scope = scopeByNode.get(node)
        const require = requireReference(node, scope)
        const factory = createRequireReference(node, scope)
        const reference = require ?? factory
        if (
          reference !== undefined &&
          !handledReferences.has(reference) &&
          !ts.isDeclarationName(reference) &&
          !ts.isTypeOfExpression(reference.parent) &&
          !ts.isPartOfTypeNode(reference) &&
          !ts.isPartOfTypeQuery(reference)
        ) {
          handledReferences.add(reference)
          addOpaque(reference)
        }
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
