import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { act, screen, waitFor } from '@testing-library/react';
import type { Context } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  accountAnswerFor,
  brainAnswerFor,
  brainPrincipalFor,
} from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  __resetLocalMenuActionBusForTests,
  subscribeLocalMenuAction,
} from '@/lib/local-menu-action-bus';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { type CollabUrlError, useCollabUrl } from '@/lib/use-collab-url';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AppConnecting } from './AppConnecting';
import { BannerToaster, closeBannerToasts } from './header-banner-toast.test-helper';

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
function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = issued(parseCloudBrainId('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4'));
const CLOUD_SERVER = issued(parseCloudServer('https://cloud.example'));
const COLLAB_URL = `wss://cloud.example/brains/${BRAIN_ID}/collab`;
const GAVE_UP = "Couldn't open this brain";
const SIGNED_OUT = "You're signed out of this brain. Sign in again to reconnect.";
const KEPT_ERRING = 'The cloud kept answering with an error. Try again in a moment.';
const PRINCIPAL = brainPrincipalFor('editor', 'account-a');
const BRAIN_SERVER: BrainServer = {
  serverInstanceId: 'server-instance',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: false,
    comments: false,
    search: false,
    uploads: false,
    trash: false,
    deleteUndo: false,
    linkGraph: false,
    agentThreads: false,
    skillMoves: false,
  },
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: null,
  editorOpenByteLimit: null,
};

function openDesktopCloudWindow(): LocalEndpointStandIn {
  Object.defineProperty(window, 'okDesktop', {
    value: { config: {}, shellWindow: {} },
    configurable: true,
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
  endpoint.answerCloud('me.get', () => accountAnswerFor(PRINCIPAL));
  endpoint.answerCloud('brains.get', () => brainAnswerFor(BRAIN_ID, PRINCIPAL));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: CLOUD_SERVER, accountId: 'account-a' },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Cloud brain',
  });
  return endpoint;
}

function answerConfigReads(
  endpoint: LocalEndpointStandIn,
  answer: () => BrainServer | Response,
): { readonly reads: () => number } {
  let reads = 0;
  endpoint.answerCloud('brains.server.get', () => {
    reads += 1;
    return answer();
  });
  return { reads: () => reads };
}

function DesktopCloudWindow() {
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
      {collab.collabUrl === null ? (
        <AppConnecting />
      ) : (
        <output data-testid="connected">{collab.collabUrl}</output>
      )}
    </Collab>
  );
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function pageAwaitsNothing(): boolean {
  return (
    vi.getTimerCount() > 0 ||
    screen.queryByRole('heading', { name: GAVE_UP }) !== null ||
    screen.queryByTestId('connected') !== null
  );
}

async function advanceMinutes(count: number) {
  for (let second = 0; second < (count * MINUTE) / SECOND; second += 1) {
    while (!pageAwaitsNothing()) await act(nextFrame);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SECOND);
    });
  }
}

function connectingToast(): HTMLElement {
  const shown = shownNoticeCards().find((card) => card.dataset.type === 'info');
  if (!shown) throw new Error('no connecting banner is shown');
  return shown;
}

function renderWindow(): void {
  renderWithI18n(
    <>
      <BannerToaster />
      <DesktopCloudWindow />
    </>,
  );
}

afterEach(async () => {
  vi.useRealTimers();
  await closeBannerToasts();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  setBrainRuntime(false);
  resetAppUpdateRequiredForTests();
  __resetLocalMenuActionBusForTests();
});

describe('a desktop cloud window whose config read the cloud keeps refusing', () => {
  test('refused as signed out, it keeps connecting for 12 minutes, then says why it could not open the brain, and signing back in opens it', async () => {
    const endpoint = openDesktopCloudWindow();
    let signedIn = false;
    const config = answerConfigReads(endpoint, () =>
      signedIn ? BRAIN_SERVER : new Response(null, { status: 401 }),
    );
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    renderWindow();
    await advanceMinutes(11);
    expect(config.reads()).toBeGreaterThan(3);
    expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
    expect(connectingToast().textContent).toContain(SIGNED_OUT);

    await advanceMinutes(2);
    expect(screen.getByRole('heading', { name: GAVE_UP })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(SIGNED_OUT);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('diagnose bundle');
    const readsWhenGaveUp = config.reads();
    await advanceMinutes(5);
    expect(config.reads()).toBe(readsWhenGaveUp);

    signedIn = true;
    vi.useRealTimers();
    await expect.poll(() => endpoint.connections.map(({ state }) => state)).toContain('open');
    act(() => endpoint.sendEvent('account'));
    await waitFor(() => expect(screen.getByTestId('connected').textContent).toBe(COLLAB_URL));
  });

  test('answering with an error, it gives up after 12 minutes, offers a bug report, and Try again and coming back online each start over', async () => {
    const endpoint = openDesktopCloudWindow();
    const config = answerConfigReads(endpoint, () => {
      const refusal = publicApiErrorEnvelope('INTERNAL_SERVER_ERROR', 'unavailable');
      return new Response(refusal.body, { status: refusal.status, headers: refusal.headers });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });

    renderWindow();
    await advanceMinutes(13);
    expect(screen.getByRole('heading', { name: GAVE_UP })).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain(KEPT_ERRING);
    const reports: unknown[] = [];
    const unsubscribe = subscribeLocalMenuAction(['report-bug'], (action, origin) =>
      reports.push({ action, origin }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Report a problem' }));
    unsubscribe();
    expect(reports).toEqual([{ action: 'report-bug', origin: { launcherBorne: false } }]);
    const readsWhenGaveUp = config.reads();

    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await advanceMinutes(1);
    expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
    expect(config.reads()).toBeGreaterThan(readsWhenGaveUp);

    await advanceMinutes(13);
    expect(screen.getByRole('heading', { name: GAVE_UP })).toBeTruthy();
    const readsWhenGaveUpAgain = config.reads();
    act(() => window.dispatchEvent(new Event('online')));
    await advanceMinutes(1);
    expect(screen.queryByRole('heading', { name: GAVE_UP })).toBeNull();
    expect(config.reads()).toBeGreaterThan(readsWhenGaveUpAgain);
  });
});
