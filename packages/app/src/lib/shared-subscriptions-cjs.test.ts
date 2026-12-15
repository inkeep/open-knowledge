import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

test('CommonJS bundles preserve same-name convergence and independent release on one socket', async () => {
  await expect(
    promisify(execFile)(process.execPath, [
      fileURLToPath(
        new URL(
          '../../tests/integration/shared-subscriptions-cjs.test-helper.cjs',
          import.meta.url,
        ),
      ),
    ]),
  ).resolves.toMatchObject({ stderr: '' });
});
