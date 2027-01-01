import { NimbaError } from '../errors.js'
import type { Org } from '../salesforce/org.js'
import { quote } from '../salesforce/soql.js'
import { redact } from '../services/redact.js'

const unavailable = 'Salesforce package version is not yet available.'
const busy = 'Salesforce is busy with another package operation.'
const rejected = 'Salesforce rejected the package installation.'

function category(message: string) {
  if (/^PACKAGE_UNAVAILABLE(?:_CRC|_ZIP)?$/.test(message) ||
    /^This package is not yet available(?: for installation)?[.!]?$/i.test(message.trim())) return unavailable
  if (/^(UNINSTALL_IN_PROGRESS|UNABLE_TO_LOCK_ROW)$/.test(message) ||
    /^unable to obtain exclusive access to this record[.!]?$/i.test(message.trim())) return busy
  return rejected
}

/** Only a read before submission or a definitive rejection can authorize another attempt. */
export class InstallFailure extends NimbaError {
  readonly summary: string
  constructor(reasons: unknown[], password?: string) {
    const messages = reasons.map(reason => typeof reason === 'string' ? reason : 'No error message returned.')
    const first = category(messages[0] ?? '')
    const summary = messages.every(message => category(message) === first) ? first : rejected
    const details = messages.map(message => redact(password ? message.replaceAll(password, '[hidden]') : message))
    super('PACKAGE_INSTALL_FAILED', [summary, ...details].join('\n'))
    this.summary = summary
  }
  get temporary() { return this.summary !== rejected }
}

/** A Salesforce REST rejection carries the error code in both the exception and the response. */
export function refusal(error: unknown, password?: string) {
  if (!(error instanceof Error) || !('data' in error) || typeof error.data !== 'object' || !error.data ||
    !('errorCode' in error.data) || error.data.errorCode !== error.name) return
  if (category(error.name) !== rejected) return new InstallFailure([error.name])
  if (['INVALID_CROSS_REFERENCE_KEY', 'INVALID_FIELD', 'INVALID_INSTALLATION_KEY', 'INSUFFICIENT_ACCESS_ON_CROSS_REFERENCE_ENTITY',
    'FIELD_INTEGRITY_EXCEPTION', 'INVALID_ID_FIELD', 'REQUIRED_FIELD_MISSING'].includes(error.name)) {
    return new InstallFailure([error.name, error.message], password)
  }
}

/** Check propagation in the subscriber org before recording any intent to install. */
export async function checkAvailability(org: Org, versionId: string) {
  let status
  try {
    const [version] = await org.query<{ InstallValidationStatus?: string }>(
      `SELECT Id, InstallValidationStatus FROM SubscriberPackageVersion WHERE Id = ${quote(versionId)}`, { tooling: true })
    status = version?.InstallValidationStatus
  } catch (error) {
    // Some orgs cannot query this field. Leave validation to the install endpoint.
    if (error instanceof Error && ['INVALID_TYPE', 'INVALID_FIELD', 'MALFORMED_QUERY', 'INSUFFICIENT_ACCESS'].includes(error.name)) return
    const failure = refusal(error)
    if (failure?.temporary) throw failure
    throw error
  }
  if (typeof status === 'string' && category(status) !== rejected) throw new InstallFailure([status])
}
