import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // tests/unit: no I/O. tests/integration: app.inject against real Postgres (ACCOUNTING_IT_DATABASE_URL).
    include: ['tests/**/*.test.ts'],
    passWithNoTests: true,
    // Integration files share one ledger: run files serially.
    fileParallelism: false,
  },
});
