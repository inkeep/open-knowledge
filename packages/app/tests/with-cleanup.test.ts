import { expect, test } from 'vitest';
import { withCleanup } from './with-cleanup.test-helper';

let restored = false;

async function markRestored() {
  restored = true;
}

function failingCleanup(message: string) {
  return async () => {
    throw new Error(message);
  };
}

test('a failed cleanup still runs the later cleanup and preserves the failed body', async () => {
  restored = false;
  const original = new Error('original assertion failed');
  const failure = await withCleanup(async () => {
    throw original;
  }, [failingCleanup('cleanup refused'), markRestored]).catch((error: unknown) => error);
  expect(restored).toBe(true);
  expect(failure).toBeInstanceOf(AggregateError);
  if (!(failure instanceof AggregateError)) throw failure;
  expect(failure.cause).toBe(original);
  expect(failure.errors).toEqual([
    original,
    expect.objectContaining({ message: 'cleanup refused' }),
  ]);
});

test('cleanup failure fails a passing body after the other cleanup finishes', async () => {
  restored = false;
  await expect(
    withCleanup(async () => undefined, [failingCleanup('cleanup refused'), markRestored]),
  ).rejects.toThrow('cleanup refused');
  expect(restored).toBe(true);
});

test('successful cleanup rethrows the original body error unchanged', async () => {
  restored = false;
  const original = new Error('original assertion failed');
  await expect(
    withCleanup(async () => {
      throw original;
    }, [markRestored]),
  ).rejects.toBe(original);
  expect(restored).toBe(true);
});
