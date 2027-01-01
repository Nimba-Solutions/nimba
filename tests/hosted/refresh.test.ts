import { expect, it, vi } from 'vitest'
import { exchangeCode, refreshTokens } from '../../hosted/salesforce.js'
import { clientSecret, startSalesforce } from './salesforce.js'

it('never gives up on a refresh, because the lost answer could hold the only token that still works', async () => {
  const salesforce = await startSalesforce(() => undefined)
  salesforce.refreshTokens.set('the-token', { orgId: '00D000000000001AAA', userId: '005000000000001AAA', username: 'a@example.com', administers: true })
  const app = { clientId: 'x', clientSecret, redirectUri: 'x', loginUrl: () => salesforce.loginUrl }
  const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort())
  try {
    await expect(exchangeCode(app, 'sandbox', 'code', 'verifier')).rejects.toThrow('aborted')
    expect(await refreshTokens(app, 'sandbox', 'the-token')).toMatchObject({ refresh_token: expect.any(String) })
  } finally {
    limit.mockRestore()
    await salesforce.stop()
  }
})
