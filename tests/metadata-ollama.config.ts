import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/metadata-ranking.ollama.ts'],
    testTimeout: 600_000,
    env: { SF_DISABLE_LOG_FILE: 'true' },
  },
})
