import JSZip from 'jszip'
import type { Received } from './server.js'

const answer = (operation: string, result: string) => `<?xml version="1.0"?><soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/">`
  + `<soapenv:Body><${operation}Response xmlns="http://soap.sforce.com/2006/04/metadata"><result>${result}</result></${operation}Response></soapenv:Body></soapenv:Envelope>`

export const isDeploy = ({ path, body }: Received) => path.includes('/Soap/') && !body.includes('checkDeployStatus')

/** Accept a deployment, and then report that it succeeded or failed with `problem`. */
export function deployAnswer({ body }: Received, problem?: string): string {
  if (!body.includes('checkDeployStatus')) return answer('deploy', '<id>0Af000000000001</id><done>false</done>')
  return answer('checkDeployStatus', `<id>0Af000000000001</id><done>true</done><success>${!problem}</success><status>${problem ? 'Failed' : 'Succeeded'}</status>`
    + `<numberComponentsDeployed>1</numberComponentsDeployed><details><componentFailures><problem>${problem ?? ''}</problem></componentFailures></details>`)
}

/** The text of each file in a deployment, by path. */
export async function deployedFiles({ body }: Received): Promise<Record<string, string>> {
  const zip = await JSZip.loadAsync(/<ZipFile>(.*)<\/ZipFile>/s.exec(body)![1]!, { base64: true })
  const files = Object.values(zip.files).filter(file => !file.dir)
  return Object.fromEntries(await Promise.all(files.map(async file => [file.name.replace(/^zip\//, ''), await file.async('text')] as const)))
}
