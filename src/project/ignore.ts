import { readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import ignore, { type Ignore } from 'ignore'

/** Never leaves this computer, whatever the project's own rules say. */
const SECRET_NAMES = new Set([
  '.git-credentials',
  '.htpasswd',
  '.my.cnf',
  '.netrc',
  '.npmrc',
  '.pgpass',
  '.pypirc',
  '_netrc',
])
const SECRET_FOLDERS = new Set([
  '.aws',
  '.azure',
  '.docker',
  '.gnupg',
  '.gsutil',
  '.kube',
  '.netlify',
  '.oci',
  '.password-store',
  '.ssh',
  '.vercel',
])
const KEY_FILE =
  /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|identity|.+\.(?:asc|gpg|jks|kdbx|key|keystore|p12|p8|pem|pfx|pgp|pkcs12|ppk))$/iu
/** Cloudflare's local secrets, Terraform's values and state, and Google's downloaded keys. */
const CLOUD_SECRET =
  /^(?:\.dev\.vars(?:\..+)?|.+\.(?:tfvars|tfvars\.json|tfstate|tfstate\..*backup)|credentials\.json|application_default_credentials\.json|client_secrets?(?:_.+)?\.json|service[-_]?account[-_]?(?:key|credentials)?\.json)$/iu
const BROWSER_STORE =
  /^(?:cookies|login data|keychains?|local state|web data|key4\.db|logins(?:-backup)?\.json|signons.*\.sqlite)$/iu
const SAMPLES = new Set(['.dev.vars.example', '.env.example', '.env.sample', '.env.template'])
/** Not project files anywhere. */
const NEVER = new Set(['.ds_store', '.git', '.hg', '.svn', 'node_modules', 'thumbs.db'])
/** Folders to leave out of a project that has no `.gitignore` to say so itself. */
const USUAL_OUTPUT = [
  '.cache/',
  '.next/',
  '.nuxt/',
  '.pnpm-store/',
  '.turbo/',
  '.venv/',
  '.yarn/',
  '__pycache__/',
  'bower_components/',
  'build/',
  'coverage/',
  'dist/',
  'out/',
  'target/',
  'vendor/',
  'venv/',
].join('\n')

/** The project's own list, in `.gitignore` syntax. It is read last, so it can overrule git's. */
export const IGNORE_FILE = '.ocboxignore'

export function isSecret(name: string): boolean {
  const lower = name.toLowerCase()
  if (SAMPLES.has(lower)) return false
  return (
    lower.startsWith('.env') ||
    SECRET_NAMES.has(lower) ||
    SECRET_FOLDERS.has(lower) ||
    KEY_FILE.test(name) ||
    CLOUD_SECRET.test(name) ||
    BROWSER_STORE.test(name)
  )
}

function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return undefined
    throw error
  }
}

/** The folder with git's shared `info/exclude` and `config`, also from a linked worktree. */
function gitFolder(root: string): string | undefined {
  const git = join(root, '.git')
  if (statSync(git, { throwIfNoEntry: false })?.isDirectory() === true) return git
  const linked = /^gitdir:\s*(.+?)\s*$/mu.exec(readOptional(git) ?? '')?.[1]
  if (linked === undefined) return undefined
  const folder = resolve(root, linked)
  const common = readOptional(join(folder, 'commondir'))?.trim()
  if (common === undefined || common === '') return folder
  return isAbsolute(common) ? common : resolve(folder, common)
}

interface Rules {
  /** The folder the rules sit in, `''` or ending in a slash. */
  readonly base: string
  readonly matcher: Ignore
}

/** Decides which files belong to the project. Ask from the root down, folders before files. */
export class ProjectRules {
  readonly #root: string
  readonly #ignorecase: boolean
  readonly #own: Rules | undefined
  readonly #byFolder = new Map<string, readonly Rules[]>()

  constructor(root: string) {
    this.#root = root
    const git = gitFolder(root)
    const config = git === undefined ? '' : (readOptional(join(git, 'config')) ?? '')
    this.#ignorecase = /^\s*ignorecase\s*=\s*true\s*$/imu.test(config)
    const own = readOptional(join(root, IGNORE_FILE))
    this.#own = own === undefined ? undefined : this.#rules('', own)
    const first: Rules[] = []
    if (git !== undefined) {
      const excluded = readOptional(join(git, 'info', 'exclude'))
      if (excluded !== undefined) first.push(this.#rules('', excluded))
    }
    first.push(this.#rules('', readOptional(join(root, '.gitignore')) ?? USUAL_OUTPUT))
    this.#byFolder.set('', first)
  }

  excludes(path: string, isFolder: boolean): boolean {
    const slash = path.lastIndexOf('/')
    const name = path.slice(slash + 1)
    if (NEVER.has(name.toLowerCase()) || isSecret(name)) return true
    let excluded = false
    const groups = this.#forFolder(slash === -1 ? '' : path.slice(0, slash))
    for (const { base, matcher } of this.#own === undefined ? groups : [...groups, this.#own]) {
      const relative = path.slice(base.length)
      const { ignored, unignored } = matcher.test(isFolder ? `${relative}/` : relative)
      if (ignored) excluded = true
      else if (unignored) excluded = false
    }
    return excluded
  }

  /** The same answer for a path whose folders were not asked about first. */
  excludesAnywhere(path: string): boolean {
    for (let at = path.indexOf('/'); at !== -1; at = path.indexOf('/', at + 1))
      if (this.excludes(path.slice(0, at), true)) return true
    return this.excludes(path, false)
  }

  #forFolder(folder: string): readonly Rules[] {
    const known = this.#byFolder.get(folder)
    if (known !== undefined) return known
    const slash = folder.lastIndexOf('/')
    const above = this.#forFolder(slash === -1 ? '' : folder.slice(0, slash))
    const text = readOptional(join(this.#root, folder, '.gitignore'))
    const rules = text === undefined ? above : [...above, this.#rules(`${folder}/`, text)]
    this.#byFolder.set(folder, rules)
    return rules
  }

  #rules(base: string, text: string): Rules {
    return { base, matcher: ignore({ ignorecase: this.#ignorecase }).add(text) }
  }
}
