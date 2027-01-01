import { defineConfig } from 'vitest/config'

// Each worker loads Salesforce's libraries. One per core is no faster, and slows single tests past their time limit.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'], maxWorkers: 4, testTimeout: 15_000,
    // The SDK opens its log asynchronously, sometimes after the fixture home has been removed.
    env: { SF_DISABLE_LOG_FILE: 'true' },
  },
})
