import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { QueryClientProvider } from '@tanstack/react-query';
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from '@tanstack/react-router';
import { act, screen, waitFor } from '@testing-library/react';
import { type Context, type FunctionComponent, useState } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BannerToaster, closeBannerToasts } from '@/components/header-banner-toast.test-helper';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { type CollabUrlError, useCollabUrl } from '@/lib/use-collab-url';
import { enterCloudWebPage } from '@/test-utils/cloud-reporter.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { BrainConnecting } from './BrainConnecting';
import { BrainShown } from './BrainShown';

interface CollabState {
  readonly collabUrl: string | null;
  readonly collabTerminal: boolean;
  readonly collabLastError: CollabUrlError | null;
  readonly retryCollab: () => void;
}

const documentContext = vi.hoisted(() => ({
  collab: undefined as Context<CollabState | null> | undefined,
}));

vi.mock('@/editor/DocumentContext', async () => {
  const { createContext, use } = await import('react');
  const collab = createContext<CollabState | null>(null);
  documentContext.collab = collab;
  return {
    useDocumentContext: () => {
      const state = use(collab);
      if (state === null) throw new Error('the connecting view rendered outside its collab state');
      return state;
    },
    useOpenBlobRunner: () => null,
  };
});

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const GAVE_UP = "Couldn't open this brain";
const BRAIN_ID = parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4');

let installed: SettingsApiFake | undefined;

afterEach(async () => {
  vi.useRealTimers();
  await closeBannerToasts();
  queryClient.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

function showHandbook() {
  if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');
  const clients = createWebClients({
    cloudServer: pageCloudServer(),
    onSignedIn: () => {},
  });
  installClients(clients);
  setBrowserBrainId(BRAIN_ID);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: clients.cloudServer, accountId: SETTINGS_API_ACCOUNT.userId },
      workspaceId: ACME.workspaceId,
      brainId: BRAIN_ID,
    },
    name: 'Handbook',
  });
}

function ConnectingBrain() {
  const collab = useCollabUrl();
  const Collab = documentContext.collab;
  if (Collab === undefined) throw new Error('the DocumentContext mock did not load');
  return (
    <Collab
      value={{
        collabUrl: collab.collabUrl,
        collabTerminal: collab.terminal,
        collabLastError: collab.lastError,
        retryCollab: collab.retry,
      }}
    >
      <BrainConnecting />
    </Collab>
  );
}

function BrainOpenedByTryAgain() {
  const [connected, setConnected] = useState(false);
  const Collab = documentContext.collab;
  if (Collab === undefined) throw new Error('the DocumentContext mock did not load');
  return (
    <Collab
      value={{
        collabUrl: connected ? 'wss://cloud.example.test/brains/b1/collab' : null,
        collabTerminal: !connected,
        collabLastError: connected ? null : { kind: 'error', code: 500 },
        retryCollab: () => setConnected(true),
      }}
    >
      {connected ? <BrainShown brainPath="/acme/handbook" alias="handbook" /> : <BrainConnecting />}
    </Collab>
  );
}

function refuseConfigReads(status: number): { readonly reads: () => number } {
  let reads = 0;
  const answered = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname !== '/api/config') return answered(input, init);
    reads += 1;
    return Promise.resolve(Response.json({ message: 'refused' }, { status }));
  });
  return { reads: () => reads };
}

function openBrain(Brain: FunctionComponent = ConnectingBrain) {
  const root = createRootRoute({ component: Outlet });
  const router = createRouter({
    routeTree: root.addChildren([
      createRoute({
        getParentRoute: () => root,
        path: '/$workspace/$brain',
        component: Brain,
      }),
    ]),
    history: createMemoryHistory({ initialEntries: ['/acme/handbook'] }),
  });
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <BannerToaster />
        <RouterProvider router={router} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function pageAwaitsNothing(): boolean {
  return vi.getTimerCount() > 0 || screen.queryByRole('heading', { name: GAVE_UP }) !== null;
}

async function advanceMinutes(count: number) {
  for (let second = 0; second < (count * MINUTE) / SECOND; second += 1) {
    while (!pageAwaitsNothing()) await act(nextFrame);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SECOND);
    });
  }
}

describe('a Brain whose config read the cloud keeps refusing', () => {
  test.each([
    { status: 403, cause: "You're signed out of this brain. Sign in again to reconnect." },
    { status: 500, cause: 'The cloud kept answering with an error. Try again in a moment.' },
  ])(
    'answering $status keeps connecting for 12 minutes, then says it could not open the Brain and why, and Try again starts over',
    async ({ status, cause }) => {
      onTestFinished(enterCloudWebPage());
      installed = installSettingsApi({ workspaces: [ACME] });
      const config = refuseConfigReads(status);
      showHandbook();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

      openBrain();
      await advanceMinutes(11);
      expect(config.reads()).toBeGreaterThan(3);
      expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
      expect(shownNoticeCards().some((card) => card.dataset.type === 'info')).toBe(true);

      await advanceMinutes(2);
      expect(screen.getByRole('heading', { name: GAVE_UP })).toBeTruthy();
      expect(screen.getByRole('alert').textContent).toContain(cause);
      const readsWhenGaveUp = config.reads();
      await advanceMinutes(5);
      expect(config.reads()).toBe(readsWhenGaveUp);

      await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await advanceMinutes(1);
      expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
      expect(config.reads()).toBeGreaterThan(readsWhenGaveUp);
    },
  );

  test('Try again that opens the Brain moves focus to the Brain', async () => {
    onTestFinished(enterCloudWebPage());
    installed = installSettingsApi({ workspaces: [ACME] });

    openBrain(BrainOpenedByTryAgain);
    await userEvent.click(await screen.findByRole('button', { name: 'Try again' }));

    await waitFor(() =>
      expect(document.activeElement).toBe(screen.getByRole('heading', { name: 'handbook' })),
    );
  });
});
