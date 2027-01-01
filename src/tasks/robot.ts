import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { BaseTask, type OptionSpecs, type TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { inTemporaryFolder } from '../metadata/metadata-api.js'
import { pairsOption, toPairs, listOption, toList, type Pairs, type List } from '../options.js'
import { openInViewer } from '../services/viewer.js'
import { runTool, type Tool } from './external-tool.js'
import { OrgTask, type NimbaContext } from './task.js'

const install = 'uv tool install robotframework'
const robot: Tool = { command: 'robot', install }
const pabot: Tool = { command: 'pabot', install: 'uv tool install robotframework-pabot' }
const libdoc: Tool = { command: 'libdoc', install }

type RobotOptions = {
  suites?: List; test?: List; include?: List; exclude?: List; skip?: List; vars?: List; name?: string; xunit?: string; options?: Pairs
  sources?: List; processes?: number; testlevelsplit?: boolean; ordering?: string; verbose?: boolean; robot_debug?: boolean; pdb?: boolean
}

/** Robot Framework calls this for each keyword. The file has the name of the class, which is how Robot Framework finds it. */
const keywordLogger = `import sys


class KeywordLogger:
    ROBOT_LISTENER_API_VERSION = 2

    def start_keyword(self, name, attributes):
        print("  {}  {}".format(attributes["kwname"], "  ".join(attributes["args"])), file=sys.__stdout__, flush=True)
`

/**
 * Suites that import CumulusCI's keywords also need CumulusCI, and the org in its own keychain. Other suites
 * find the org in the environment variables SF_ORG_INSTANCE_URL and SF_ACCESS_TOKEN.
 */
export class Robot extends OrgTask<RobotOptions> {
  static override description = 'Run Robot Framework tests against the org.'
  static override optionsSchema: OptionSpecs = {
    suites: { ...listOption('Files and folders with the tests to run.'), default: 'tests' },
    test: listOption('Names of the tests to run. * matches any text.'),
    include: listOption('Run only tests with these tags.'),
    exclude: listOption('Leave out tests with these tags.'),
    skip: listOption('Mark tests with these tags as skipped.'),
    vars: listOption('Variables for the tests, as NAME:value.'),
    name: { type: 'string', description: 'The name of the whole run in the report.' },
    xunit: { type: 'string', description: 'An xUnit file to write the results to.' },
    options: pairsOption('Other options of the robot command, by their long names, such as "loglevel:DEBUG,outputdir:results".'),
    sources: listOption('Names of sources of the project that the tests need. Tests can import their files, and suites can name one as source:path.'),
    processes: { type: 'integer', minimum: 1, default: 1, description: 'How many processes run the tests. More than one needs pabot.' },
    testlevelsplit: { type: 'boolean', default: false, description: 'Divide single tests among the processes, instead of whole suites. Has no effect with one process.' },
    ordering: { type: 'string', description: 'A pabot file with the order of the tests. Has no effect with one process.' },
    verbose: { type: 'boolean', default: false, description: 'Log each keyword as it runs. With more than one process, pabot keeps those lines in its own output files.' },
    robot_debug: { type: 'boolean', default: false, description: 'Not supported, because the tests run without a terminal. Run the robot command yourself to debug them.' },
    pdb: { type: 'boolean', default: false, description: 'Not supported, for the same reason.' },
  }
  static override outputs = { robot_outputdir: { type: 'string' as const, description: 'The folder with the report.' } }

  async execute(): Promise<TaskResult> {
    const { connection } = this.org
    const { robot_debug, pdb, verbose, processes = 1, testlevelsplit, ordering } = this.options
    if (robot_debug || pdb) throw new NimbaError('NOT_SUPPORTED', 'A debugger needs a terminal, and Nimba runs the tests without one. Run the robot command yourself, with SF_ORG_INSTANCE_URL and SF_ACCESS_TOKEN set.')
    const { outputdir = '.', ...options } = toPairs(this.options.options)
    const robot_outputdir = resolve(this.ctx.projectDir, String(outputdir))
    const sources = new Map(toList(this.options.sources).map(source => [source, this.folderOf(source)]))
    const suites = toList(this.options.suites ?? 'tests').map(suite => {
      const [source, path] = [suite.slice(0, suite.lastIndexOf(':')), suite.slice(suite.lastIndexOf(':') + 1)]
      return sources.has(source) ? join(sources.get(source)!, path) : suite
    })
    const parallel = processes > 1
    const env = { SF_ORG_INSTANCE_URL: connection.instanceUrl, SF_ACCESS_TOKEN: connection.accessToken ?? '' }
    const { code, output } = await inTemporaryFolder(async folder => {
      const listener = join(folder, 'KeywordLogger.py')
      if (verbose) await writeFile(listener, keywordLogger)
      const args = [
        ...parallel ? ['--pabotlib', '--processes', String(processes), ...commandLine({ testlevelsplit, ordering })] : [],
        ...commandLine({ pythonpath: [this.ctx.projectDir, ...sources.values()], outputdir: robot_outputdir, variable: `ORG:${this.ctx.orgName}` }),
        ...commandLine(options), ...commandLine(this.named()), ...commandLine({ listener: verbose ? listener : undefined }), ...suites,
      ]
      return this.org.whileAnotherProgramWrites('robot', () => runTool(parallel ? pabot : robot, { args, env }, this.ctx))
    })
    const data = { robot_outputdir }
    if (code === 0) return { success: true, data }
    // Robot answers with the number of failed tests, and from 251 with a problem of its own.
    const error = code !== null && code <= 250 ? new NimbaError('TESTS_FAILED', `Failed tests: ${code === 250 ? '250 or more' : code}. The report is in ${robot_outputdir}.`)
      : new NimbaError('ROBOT_FAILED', `Robot Framework could not run the tests.\n${output}`)
    return { success: false, data, error }
  }

  private folderOf(source: string): string {
    const folder = this.ctx.sourceFolder?.(source)
    if (!folder) throw new NimbaError('SOURCE_NOT_FOUND', `The project has no source named ${source}. Add it under sources in nimba.yml.`)
    return folder
  }

  /** The options of this task that the robot command has under the same name or another. */
  private named(): Record<string, unknown> {
    const { test, include, exclude, skip, vars, name, xunit } = this.options
    return { test: toList(test), include: toList(include), exclude: toList(exclude), skip: toList(skip), variable: toList(vars), name, xunit }
  }
}

/** Options as robot.run takes them, on the command line: a list repeats its option, and true stands alone. */
const commandLine = (options: Record<string, unknown>): string[] => Object.entries(options).flatMap(([name, value]) =>
  [value].flat().flatMap(item => item === undefined || item === null || item === false ? [] : item === true ? [`--${name}`] : [`--${name}`, String(item)]))

export class RobotLibDoc extends BaseTask<{ path: string; output?: string; title?: string | null; preview?: boolean }> {
  declare protected ctx: NimbaContext
  static override description = 'Write the documentation of a Robot Framework library or resource file.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The library or resource file.' },
    output: { type: 'string', default: 'Keywords.html', description: 'The file to write. Its extension chooses the format.' },
    title: { type: ['string', 'null'], description: 'The title of the documentation.' },
    preview: { type: 'boolean', default: false, description: 'Open the file when it is ready.' },
  }

  get taskName() { return 'RobotLibDoc' }

  async execute(): Promise<TaskResult> {
    const { path, output: file = 'Keywords.html', title, preview } = this.options
    if (/[,*?]/.test(path)) throw new NimbaError('NOT_SUPPORTED', 'Nimba documents one library or resource file at a time.')
    const { code, output } = await runTool(libdoc, { args: ['--pythonpath', this.ctx.projectDir, ...commandLine({ name: title }), path, file] }, this.ctx)
    if (code !== 0) throw new NimbaError('ROBOT_FAILED', `Robot Framework could not document ${path}.\n${output}`)
    if (preview) await openInViewer(resolve(this.ctx.projectDir, file)).catch(() => this.logger.warn(`This computer could not open ${file}.`))
    return { success: true }
  }
}

/** Robot Framework has no command for this, only a Python module, which version 8 may not have. uv finds a Python that has it. */
const testdoc: Tool = { command: 'uv', install: 'see https://docs.astral.sh/uv/getting-started/installation' }

export class RobotTestDoc extends BaseTask<{ path: string; output: string }> {
  declare protected ctx: NimbaContext
  static override description = 'Write a web page that documents Robot Framework tests.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', required: true, description: 'The file or folder with the tests.' },
    output: { type: 'string', required: true, description: 'The HTML file to write.' },
  }

  get taskName() { return 'RobotTestDoc' }

  async execute(): Promise<TaskResult> {
    const { path, output: file } = this.options
    const { projectDir } = this.ctx
    await mkdir(dirname(resolve(projectDir, file)), { recursive: true })
    const { code, output } = await runTool(testdoc, { args: ['tool', 'run', '--from', 'robotframework<8', 'python', '-m', 'robot.testdoc', path, file] }, this.ctx)
    if (code !== 0) throw new NimbaError('ROBOT_FAILED', `Robot Framework could not document ${path}.\n${output}`)
    return { success: true }
  }
}
