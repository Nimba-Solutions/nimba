import { NimbaError } from '../errors.js'
import type { Org } from './org.js'
import { quote } from './soql.js'

/** The ID of the user that Nimba is logged in as. */
export async function runningUserId(org: Org): Promise<string> {
  const [user] = await org.query<{ Id: string }>(`SELECT Id FROM User WHERE Username = ${quote(org.identity.username)}`)
  if (!user) throw new NimbaError('USER_NOT_FOUND', 'The org does not show the user who is logged in.')
  return user.Id
}
