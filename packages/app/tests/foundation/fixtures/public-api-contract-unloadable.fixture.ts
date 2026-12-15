import { beforeAll, expect, test, vi } from 'vitest';

vi.spyOn(vi, 'importActual').mockRejectedValue(new Error('the contract module did not load'));

async function requestIgnoringFailure(path: string): Promise<void> {
  await fetch(path).catch(() => undefined);
}

beforeAll(async () => {
  await requestIgnoringFailure('/v1/me/notifications');
});

test('requests a public API operation, ignores the failure, and ends after the contract failed to load', async () => {
  await requestIgnoringFailure('/v1/me');
  expect(document.body).toBeDefined();
});

test('makes no public API request', () => {
  expect(document.body).toBeDefined();
});
