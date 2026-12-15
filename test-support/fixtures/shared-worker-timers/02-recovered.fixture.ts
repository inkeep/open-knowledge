import { expect, test } from 'vitest';
import { worker } from './worker.test-helper.ts';

test('the next file in the same fork can schedule a timeout', async () => {
  expect(worker.enteredFailedSetup).toBe(true);
  await expect(new Promise((resolve) => setTimeout(resolve, 0, 'delivered'))).resolves.toBe(
    'delivered',
  );
});
