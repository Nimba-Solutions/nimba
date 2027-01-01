import { NimbaError } from '../errors.js'
import { parseVersion, satisfies, type Version } from '../packages/versions.js'

/** Gives the value of a field such as `org_config.scratch`. */
export type Read = (field: string) => unknown
type Node = (read: Read) => unknown
/** A task that a condition runs, as in `tasks.check_chatter_enabled()`, or `tasks.shared:check()` for one of the source named shared. */
export type Call = { task: string; options: Record<string, unknown> }
/** `calls` are keyed by the name under which `test` reads their answers. */
export type Condition = { fields: ReadonlySet<string>; calls: ReadonlyMap<string, Call>; test(read: Read): boolean }

const readable = /^(project_config\.(project(__\w+)+|repo_branch)|org_config\.(scratch|username|org_id|instance_url|namespace|installed_packages))$/
const token = /\s*(?:(\d+(?:\.\d+)?)|"([^"\\]*)"|'([^'\\]*)'|(tasks\.[\w.:-]+(?=\s*\()|[A-Za-z_][\w.]*)|(==|!=|<=|>=|[<>()[\],=]))/y
const constants: Record<string, unknown> = { True: true, true: true, False: false, false: false, None: null, none: null }
const comparisons: Record<string, (a: never, b: never) => boolean> = {
  '==': (a, b) => a === b, '!=': (a, b) => a !== b,
  '<': (a, b) => a < b, '<=': (a, b) => a <= b, '>': (a, b) => a > b, '>=': (a, b) => a >= b,
}

/** Reads a CumulusCI `when`. It refuses whatever it cannot decide exactly as CumulusCI would. */
export function parseCondition(text: string): Condition {
  const parser = new Parser(text)
  const node = parser.parse()
  return { fields: parser.fields, calls: parser.calls, test: read => truthy(node(read)) }
}

type Token = { value?: unknown; name?: string; sign?: string }

class Parser {
  readonly fields = new Set<string>()
  readonly calls = new Map<string, Call>()
  private readonly tokens: Token[] = []
  private at = 0

  constructor(private readonly text: string) {
    const scan = new RegExp(token)
    const end = text.trimEnd().length
    while (scan.lastIndex < end) {
      const match = scan.exec(text)
      if (!match) throw this.refuse('it holds syntax Nimba does not read')
      const [, number, double, single, name, sign] = match
      this.tokens.push(number !== undefined ? { value: Number(number) } : name !== undefined ? { name }
        : sign !== undefined ? { sign } : { value: double ?? single })
    }
  }

  parse(): Node {
    const node = this.or()
    if (this.at < this.tokens.length) throw this.refuse('it does not end where expected')
    return node
  }

  private or(): Node {
    const left = this.and()
    if (!this.word('or')) return left
    const right = this.or()
    return read => truthy(left(read)) || truthy(right(read))
  }

  private and(): Node {
    const left = this.not()
    if (!this.word('and')) return left
    const right = this.and()
    return read => truthy(left(read)) && truthy(right(read))
  }

  private not(): Node {
    if (!this.word('not')) return this.comparison()
    const node = this.not()
    return read => !truthy(node(read))
  }

  private comparison(): Node {
    const left = this.value()
    const compare = comparisons[this.tokens[this.at]?.sign ?? '']
    if (compare) {
      this.at++
      const right = this.value()
      return read => compare(left(read) as never, right(read) as never)
    }
    const negated = this.tokens[this.at]?.name === 'not' && this.tokens[this.at + 1]?.name === 'in'
    if (negated) this.at++
    if (!this.word('in')) return left
    const right = this.value()
    return read => contains(right(read), left(read)) !== negated
  }

  private value(): Node {
    const next = this.tokens[this.at++]
    if (next?.sign === '(') {
      const node = this.or()
      this.expect(')')
      return node
    }
    if (next?.sign === '[') {
      const items = this.list(']')
      return read => items.map(item => item(read))
    }
    if (next && 'value' in next) return () => next.value
    if (next?.name === undefined || ['and', 'or', 'not', 'in'].includes(next.name)) throw this.refuse('a value is missing')
    if (Object.hasOwn(constants, next.name)) return () => constants[next.name!]
    return this.sign('(') ? this.call(next.name) : this.field(next.name)
  }

  private field(name: string): Node {
    if (!readable.test(name)) throw this.refuse(`Nimba cannot read ${name}`)
    this.fields.add(name)
    return read => read(name)
  }

  /** The options are written as in Python, such as `value=True`. */
  private task(task: string): Node {
    const options: Record<string, unknown> = {}
    while (!this.sign(')')) {
      const option = this.tokens[this.at++]?.name
      if (!option || !this.sign('=')) throw this.refuse(`the options of ${task} need names, as in value=True`)
      const value = this.tokens[this.at++]
      if (value && 'value' in value) options[option] = value.value
      else if (value?.name && Object.hasOwn(constants, value.name)) options[option] = constants[value.name]
      else throw this.refuse(`${option} is not a plain value`)
      if (!this.sign(',') && this.tokens[this.at]?.sign !== ')') throw this.refuse(') is missing')
    }
    const key = `tasks.${task}(${JSON.stringify(options)})`
    this.calls.set(key, { task, options })
    return read => read(key)
  }

  private call(name: string): Node {
    if (name.startsWith('tasks.')) return this.task(name.slice('tasks.'.length))
    const [, owner = '', method = ''] = /^(.*)\.(\w+)$/.exec(name) ?? []
    const first = this.at
    const args = this.list(')')
    if (name === 'org_config.has_minimum_package_version') {
      const [namespace, version] = [this.tokens[first]?.value, this.tokens[first + 2]?.value]
      if (args.length !== 2 || typeof namespace !== 'string' || typeof version !== 'string') {
        throw this.refuse('has_minimum_package_version needs a namespace and a version, as in (\'npsp\', \'3.1\')')
      }
      const required = parseVersion(version)
      const packages = this.field('org_config.installed_packages')
      return read => atLeast((packages(read) as Packages)[namespace], required)
    }
    if ((method !== 'startswith' && method !== 'endswith') || args.length !== 1) throw this.refuse(`Nimba cannot call ${name}`)
    const text = this.field(owner)
    return read => {
      const [value, part] = [text(read), args[0]!(read)]
      if (typeof value !== 'string' || typeof part !== 'string') throw this.refuse(`${owner} or its argument is not text`)
      return method === 'startswith' ? value.startsWith(part) : value.endsWith(part)
    }
  }

  private list(end: string): Node[] {
    const items: Node[] = []
    while (!this.sign(end)) {
      items.push(this.or())
      if (!this.sign(',') && this.tokens[this.at]?.sign !== end) throw this.refuse(`${end} is missing`)
    }
    return items
  }

  private word = (name: string) => this.tokens[this.at]?.name === name && Boolean(++this.at)
  private sign = (sign: string) => this.tokens[this.at]?.sign === sign && Boolean(++this.at)
  private expect(sign: string) { if (!this.sign(sign)) throw this.refuse(`${sign} is missing`) }
  private refuse = (reason: string) => new NimbaError('CONDITION_UNSUPPORTED', `The condition "${this.text}" cannot run: ${reason}.`)
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  return typeof value === 'object' && value !== null ? Object.keys(value).length > 0 : Boolean(value)
}

function contains(container: unknown, item: unknown): boolean {
  if (Array.isArray(container)) return container.includes(item)
  if (typeof container === 'string' && typeof item === 'string') return container.includes(item)
  if (typeof container === 'object' && container !== null) return Object.hasOwn(container, String(item))
  throw new NimbaError('CONDITION_FAILED', '"in" needs a list, a mapping or text on its right.')
}

/** Installed versions, by each name a condition can use for a package. */
export type Packages = Record<string, Version[]>

function atLeast(installed: Version[] | undefined, required: Version): boolean {
  if (!installed?.length) return false
  if (installed.length > 1) throw new NimbaError('CONDITION_FAILED', 'More than one installed package has that namespace.')
  return satisfies(installed[0]!, required)
}
