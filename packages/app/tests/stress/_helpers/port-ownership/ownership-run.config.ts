import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from '@playwright/test';
import stock from '../../../../playwright.config.ts';
import {
  OWNED_WORKER_CASE_CALLER,
  OWNED_WORKER_NESTED_RUN_DEADLINE_MS,
  PRODUCTION_SHELL_STARTUP_CALLER,
  PRODUCTION_SHELL_STARTUP_NESTED_DEADLINE_MS,
} from './owned-worker-deadlines.test-helper.ts';

const runDir = process.env.OK_PORT_OWNERSHIP_RUN_DIR;
if (!runDir) throw new Error('OK_PORT_OWNERSHIP_RUN_DIR is required');
const stressDir = fileURLToPath(new URL('../..', import.meta.url));
const warmCacheSetup = fileURLToPath(new URL('../global-warm-cache.ts', import.meta.url));
const lifetimeSetup = fileURLToPath(new URL('./lifetime-global-setup.ts', import.meta.url));
const caller = process.env.OK_PORT_OWNERSHIP_CALLER;
const ownedWorkerCase = caller === OWNED_WORKER_CASE_CALLER;
const runDeadline =
  caller === PRODUCTION_SHELL_STARTUP_CALLER
    ? PRODUCTION_SHELL_STARTUP_NESTED_DEADLINE_MS
    : caller?.startsWith('lifetime-')
      ? 5_000
      : ownedWorkerCase
        ? OWNED_WORKER_NESTED_RUN_DEADLINE_MS
        : 110_000;

export default defineConfig({
  ...stock,
  testDir: stressDir,
  testMatch: [/.*\.e2e\.ts$/, /.*\.ownership-case\.ts$/],
  globalSetup:
    caller === 'global-warm-cache.ts'
      ? [warmCacheSetup]
      : caller?.startsWith('lifetime-')
        ? [lifetimeSetup]
        : [],
  captureGitInfo: { commit: false, diff: false },
  globalTimeout: runDeadline,
  outputDir: join(runDir, 'test-results'),
  reporter: [['json', { outputFile: join(runDir, 'results.json') }]],
  retries: 0,
  workers: 2,
  use: ownedWorkerCase
    ? {
        ...stock.use,
        headless: true,
        launchOptions: {
          executablePath: join(runDir, 'owned-worker-case-launches-no-browser'),
        },
      }
    : { ...stock.use, headless: true },
});
