import { hrtime } from 'node:process';
import { expect, test, vi } from 'vitest';

test('a file leaves a fake process clock installed', () => {
  vi.useFakeTimers({ toFake: ['hrtime'] });
  expect(process.hrtime).not.toBe(hrtime);
});
