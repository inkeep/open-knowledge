import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));

test('plain Node imports the actual lean entry without boot or app lifecycle side effects', () => {
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--conditions=development',
      '--input-type=module',
      '-e',
      `import { createBrainDispatcher } from ${JSON.stringify(new URL('./routing.ts', import.meta.url).href)}; console.log(typeof createBrainDispatcher);`,
    ],
    {
      cwd: resolve(here, '../..'),
      encoding: 'utf8',
      timeout: 15_000,
      env: { ...process.env, NODE_ENV: 'test', DO_NOT_TRACK: '1' },
    },
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toBe('function\n');
});
