import * as Sentry from '@sentry/react';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { sentErrors } from './sentry-envelopes.test-helper';

const sent = vi.hoisted(() => ({ envelopes: [] as unknown[] }));

vi.mock('@sentry/react', async (importOriginal) => {
  const { withStubTransport } = await import('./sentry-envelopes.test-helper');
  return withStubTransport(await importOriginal(), sent.envelopes);
});

beforeAll(() => {
  vi.stubEnv('VITE_SENTRY_DSN', 'https://public@sentry.test/1');
  vi.stubEnv('VITE_SENTRY_TRACES_SAMPLE_RATE', '0');
});

afterAll(() => {
  vi.unstubAllEnvs();
});

async function sentMessages(): Promise<(string | undefined)[]> {
  await Sentry.flush(2_000);
  return sentErrors(sent.envelopes).map((event) => event.exception.values[0]?.value);
}

test('reports only while the account is signed in, without breadcrumbs from the signed-out time', async () => {
  const { setSentrySignedIn } = await import('./sentry');
  Sentry.captureException(new Error('before sign-in'));
  expect(Sentry.getClient()).toBeUndefined();

  setSentrySignedIn(true);
  await expect.poll(() => Sentry.getClient(), { timeout: 5_000 }).toBeDefined();
  Sentry.captureException(new Error('signed in'));
  expect(await sentMessages()).toHaveLength(1);

  setSentrySignedIn(false);
  Sentry.addBreadcrumb({ category: 'signed-out-breadcrumb', message: 'while signed out' });
  Sentry.captureException(new Error('signed out'));
  expect(await sentMessages()).toHaveLength(1);

  setSentrySignedIn(true);
  Sentry.captureException(new Error('signed in again'));
  expect(await sentMessages()).toHaveLength(2);
  const categories = sentErrors(sent.envelopes)
    .at(-1)
    ?.breadcrumbs.map((breadcrumb) => breadcrumb.category);
  expect(categories).not.toContain('signed-out-breadcrumb');
});
