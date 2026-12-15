import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentHostRoot } from './desktop-root-app';

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('a signed-out person on the Cloud web launcher sees the welcome page at once, with no clients interface installed', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      return url.pathname === '/auth/sign-in-methods'
        ? Response.json({ socialProviders: ['google'], emailCode: false })
        : publicApiError(401, 'UNAUTHORIZED', 'Signed out');
    }),
  );

  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <DocumentHostRoot launcherShell pathname="/" search="" />
    </QueryClientProvider>,
  );

  expect(screen.getByRole('heading', { name: 'Continue to OpenKnowledge' })).toBeTruthy();
  expect(await screen.findByRole('button', { name: 'Continue with Google' })).toBeTruthy();
  expect(() => clients()).toThrow();
});
