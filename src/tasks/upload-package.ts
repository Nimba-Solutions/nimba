import type { OptionSpecs, TaskResult } from '@db-lyon/flowkit'
import { uploadPackage, type Upload } from '../packages/upload.js'
import { dependencyVersions, resolutionOptions, type ResolutionOptions } from './dependency-options.js'
import { OrgTask } from './task.js'

type Options = Upload & ResolutionOptions & { dependencies?: unknown[] }

export class UploadPackage extends OrgTask<Options> {
  static override description = 'Upload a version of a first-generation managed package. The org is the packaging org.'
  static override optionsSchema: OptionSpecs = {
    name: { type: 'string', required: true, minLength: 1, description: 'The name of the version.' },
    namespace: { type: 'string', required: true, minLength: 1, description: 'The namespace of the package.' },
    production: { type: 'boolean', default: false, description: 'Upload a production release instead of a beta.' },
    major_version: { type: 'integer', minimum: 0, description: 'The major version. Defaults to the latest one.' },
    minor_version: { type: 'integer', minimum: 0, description: 'The minor version. Defaults to the next free one.' },
    description: { type: 'string', description: 'What the version contains.' },
    password: { type: 'string', description: 'The key that people need to install the version.' },
    post_install_url: { type: 'string', description: 'The page with instructions for after the installation.' },
    release_notes_url: { type: 'string', description: 'The page with the release notes.' },
    dependencies: { type: 'array', description: 'What the package needs, as in update_dependencies. The result lists the version IDs.' },
    ...resolutionOptions,
  }
  static override outputs = {
    version_number: { type: 'string' as const }, version_id: { type: 'string' as const, description: 'The ID to install the version by.' },
    package_id: { type: 'string' as const }, dependencies: { type: 'array' as const, description: 'The versions it needs, each as a version_id.' },
  }

  async execute(): Promise<TaskResult> {
    const { dependencies = [], ...upload } = this.options
    // An upload cannot be undone, so whatever can fail comes before it.
    const { projectDir, devHub } = this.ctx
    const needed = await dependencyVersions(this.org, dependencies, this.options, { projectDir, devHub, logger: this.logger })
    const uploaded = await uploadPackage(this.org, upload, this.logger, this.ctx.signal)
    this.logger.info(`Uploaded version ${uploaded.version_number}.`)
    return { success: true, data: { ...uploaded, dependencies: needed.map(version_id => ({ version_id })) } }
  }
}
