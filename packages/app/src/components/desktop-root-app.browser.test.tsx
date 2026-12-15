import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentHostRoot } from './desktop-root-app';

const DELETED_ADA = {
  userId: 'user_ada_lovelace_000000000000000000',
  name: 'Ada',
  email: 'ada@example.test',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: new Date(2026, 10, 13, 12).toISOString(),
} as const;

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('a deleted account opening a workspace invitation on the Cloud web launcher sees the deleted-account screen', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input), location.href);
      return url.pathname.endsWith('/v1/me')
        ? Response.json(DELETED_ADA)
        : publicApiError(404, 'NOT_FOUND', 'Not found');
    }),
  );

  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <DocumentHostRoot launcherShell pathname="/invitations/inv_1" search="" />
    </QueryClientProvider>,
  );

  expect(
    await screen.findByRole('heading', {
      level: 1,
      name: 'This account was deleted on November 13, 2026',
    }),
  ).toBeTruthy();
});
