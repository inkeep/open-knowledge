import { expect, test } from 'vitest';
import { worker } from './worker.test-helper.ts';

test('frames still arrive after cleanup without a second repair', async () => {
  expect(worker.repairs).toHaveLength(1);
  await expect(new Promise(requestAnimationFrame)).resolves.toEqual(expect.any(Number));
});
