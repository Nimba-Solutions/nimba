import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Project } from '../src/project.js'

it("runs a project's own TypeScript task, which imports Nimba and flowkit without installing them", async () => {
  const directory = await mkdtemp(join(tmpdir(), 'nimba-own-task-'))
  try {
    await mkdir(join(directory, 'tasks'))
    await writeFile(join(directory, 'nimba.yml'), 'tasks: { check: { class_path: tasks/check, options: { mode: fast } } }')
    await writeFile(join(directory, 'tasks', 'check.ts'), `import { BaseTask, type TaskResult } from '@db-lyon/flowkit'
import { OrgTask } from 'nimba'

export default class Check extends OrgTask<{ mode: string }> {
  async execute(): Promise<TaskResult> {
    return { success: true, data: { mode: this.options.mode, flowkit: this instanceof BaseTask } }
  }
}`)
    expect(await (await Project.load(directory)).runTask('check')).toMatchObject({ success: true, data: { mode: 'fast', flowkit: true } })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
