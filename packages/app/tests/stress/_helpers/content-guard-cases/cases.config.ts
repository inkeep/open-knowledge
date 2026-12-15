import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: '*.guard-case.ts',
  workers: 1,
  retries: 0,
  timeout: 30_000,
  globalTimeout: 60_000,
  reporter: [['json', { outputFile: process.env.OK_CONTENT_GUARD_REPORT }]],
  use: { headless: true, trace: 'off', video: 'off' },
});
