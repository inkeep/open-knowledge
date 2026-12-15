import {
  LAUNCHER_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { OFFERED_PLANS, SIGN_UP_TRIALS } from '@/lib/plan-offers.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { DocumentHostRoot } from './desktop-root-app';

const api = vi.hoisted(() => ({ fake: {} as Record<string, unknown> }));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApi: async () =>
    Object.assign(() => {
      throw new Error('the client is a callable proxy and must never be invoked directly');
    }, api.fake),
}));

function served(body: unknown) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'full',
    fetch: async () => Response.json(body),
  });
}

function signedInWithNoWorkspace(): void {
  const empty = { items: [], nextCursor: null };
  api.fake = {
    me: {
      get: async () => ({
        userId: 'usr_setup',
        name: 'Sarah Lee',
        email: 'sarah@example.com',
        image: null,
        imageSource: null,
        createdAt: '2026-01-01T00:00:00.000Z',
        companyDomain: null,
        deactivatedAt: null,
      }),
      settings: { get: async () => ({ settings: {} }) },
      joinableWorkspaces: { list: async () => empty },
      invitations: { list: (input: never) => served(empty).me.invitations.list(input) },
    },
    plans: {
      list: (input: never) => served({ items: OFFERED_PLANS, nextCursor: null }).plans.list(input),
    },
    trialOffers: {
      list: (input: never) =>
        served({ items: SIGN_UP_TRIALS, nextCursor: null }).trialOffers.list(input),
    },
    workspaces: { list: async () => empty },
  };
}

beforeEach(() => {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = LAUNCHER_SHELL_META_CONTENT;
  document.head.prepend(meta);
  const runnerUrl = location.href;
  history.replaceState(history.state, '', '/setup');
  onTestFinished(() => {
    history.replaceState(history.state, '', runnerUrl);
    meta.remove();
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

test('a signed-in person on the Cloud web launcher reaches the create control on the setup page', async () => {
  signedInWithNoWorkspace();

  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <DocumentHostRoot launcherShell pathname="/setup" search="" />
    </QueryClientProvider>,
  );

  expect(await screen.findByTestId('setup-continue', undefined, { timeout: 10_000 })).toBeTruthy();
  expect(screen.queryByText(/could not be reached/)).toBeNull();
});
