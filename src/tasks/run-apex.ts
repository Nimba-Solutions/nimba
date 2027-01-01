import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { NimbaError } from '../errors.js'
import { injectNamespace, usesOf, type NamespaceOptions } from '../metadata/namespace.js'
import type { Installable } from './installable.js'
import { OrgTask } from './task.js'

type Options = Omit<NamespaceOptions, 'namespaced_org'> & { namespaced?: boolean; apex?: string; path?: string; param1?: string; param2?: string }

export class RunApex extends OrgTask<Options> {
  static override description = 'Run anonymous Apex, from a file, from an option or from both.'
  static override optionsSchema: OptionSpecs = {
    path: { type: 'string', description: 'A file with Apex code to run.' },
    apex: { type: 'string', description: 'Apex code to run, after the code in the file.' },
    param1: { type: 'string', description: 'The text that replaces %%%PARAM_1%%% in the code.' },
    param2: { type: 'string', description: 'The text that replaces %%%PARAM_2%%% in the code.' },
    namespace_inject: { type: ['string', 'null'], description: 'The namespace that replaces tokens such as %%%NAMESPACE%%% in the code. If it is null, they become nothing.' },
    managed: { type: 'boolean', description: 'Fill the tokens with the namespace. Defaults to whether the org has the package of namespace_inject.' },
    namespaced: { type: 'boolean', description: 'Fill the %%%NAMESPACED_ORG%%% and %%%NAMESPACED_RT%%% tokens. Defaults to whether the org has the namespace of namespace_inject.' },
  }

  static installable: Installable = { files: async ({ path }) => typeof path === 'string' ? [path] : [], repeatable: false }

  protected override validate() {
    if (this.ctx.background && (this.options.path || this.options.apex !== this.ctx.background.unscheduleApex)) {
      throw new NimbaError('FOREGROUND_REQUIRED', 'Run custom anonymous Apex in the foreground.')
    }
    if (!this.options.apex && !this.options.path) throw new NimbaError('INVALID_OPTIONS', 'Set apex, path or both.')
  }

  async execute(): Promise<TaskResult> {
    const result = await this.org.connection.tooling.executeAnonymous(await this.code())
    if (!result.compiled) throw new NimbaError('APEX_COMPILE', `Line ${result.line}: ${result.compileProblem}`)
    if (!result.success) throw new NimbaError('APEX_FAILED', [result.exceptionMessage, result.exceptionStackTrace].filter(Boolean).join('\n'))
    return { success: true }
  }

  private async code(): Promise<string> {
    const { apex, path, param1 = '', param2 = '' } = this.options
    const file = path && await readFile(resolve(this.ctx.projectDir, path), 'utf8')
    const code = [file, apex].filter(Boolean).join('\n')
    if (!code.includes('%%%')) return code
    if (code.includes('%%%NAMESPACE') && this.options.namespace_inject === undefined) throw new NimbaError('INVALID_OPTIONS', 'The code has namespace tokens. Set namespace_inject to the namespace.')
    const uses = await usesOf(this.org, { ...this.options, namespaced_org: this.options.namespaced })
    return injectNamespace(uses)('', code).content
      .replaceAll('%%%NAMESPACED_RT%%%', uses.namespacedOrg ? `${uses.namespace}.` : '')
      .replaceAll('%%%PARAM_1%%%', param1).replaceAll('%%%PARAM_2%%%', param2)
  }
}
