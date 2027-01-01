import { afterEach, expect, it } from 'vitest'
import { parseCondition } from '../src/conditions/condition.js'
import { conditionEvaluator } from '../src/conditions/evaluate.js'
import { localOrg, records } from './server.js'

let close = async (): Promise<unknown> => undefined
afterEach(() => close())

const installed = (NamespacePrefix: string, version: number[], IsBeta = false) => ({
  SubscriberPackage: { Id: '033' + NamespacePrefix, NamespacePrefix },
  SubscriberPackageVersion: { MajorVersion: version[0], MinorVersion: version[1], PatchVersion: version[2], BuildNumber: version[3], IsBeta },
})

it('decides the conditions CumulusCI and its projects use', async () => {
  const server = await localOrg(() => records(installed('npsp', [3, 200, 0, 1]), installed('beta', [1, 0, 0, 4], true)))
  close = server.close
  const decide = conditionEvaluator({ source_format: 'sfdx', git: { prefix_feature: 'feature/' } }, { projectDir: '.', org: server.org } as never, async ({ task, options }) => task === 'on' ? options.value ?? true : ['A'])
  const cases: Record<string, boolean> = {
    'project_config.project__source_format == "sfdx" and org_config.scratch': true,
    'project_config.project__source_format != "sfdx" or not org_config.scratch': false,
    'not org_config.namespace': true,
    "'.my.' not in org_config.instance_url and '127.0.0.1' in org_config.instance_url": true,
    'project_config.project__missing': false,
    'project_config.project__git__prefix_feature.startswith("feature")': true,
    "'npsp' in org_config.installed_packages": true,
    "'hed' not in org_config.installed_packages": true,
    "org_config.has_minimum_package_version('npsp', '3.99')": true,
    "org_config.has_minimum_package_version('npsp', '3.201')": false,
    "org_config.has_minimum_package_version('beta', '1.0')": false,
    "org_config.has_minimum_package_version('beta', '1.0b3')": true,
    "not org_config.has_minimum_package_version('hed', '1.0')": true,
    'not tasks.on()': false,
    'tasks.on(value=False) or "B" in tasks.names()': false,
    '"A" in tasks.names() and tasks.on(value="yes", other=1)': true,
    'project_config.project__source_format in ["mdapi", "sfdx"] and (False or True)': true,
  }
  for (const [condition, expected] of Object.entries(cases)) expect([condition, await decide(condition, {} as never)]).toEqual([condition, expected])
})

it('refuses what it cannot decide, before anything runs', () => {
  const refused = ['tasks.on(True)', 'tasks.on(value=tasks.off())', 'tasks.on', 'org_config.is_person_accounts_enabled', "project_config.project__name | upper", 'org_config.scratch org_config.scratch',
    '(org_config.scratch', "'npsp' in", "org_config.has_minimum_package_version('npsp')", "org_config.username.lower() == 'x'", "'open"]
  for (const text of refused) expect(() => parseCondition(text), text).toThrow('cannot run')
})
