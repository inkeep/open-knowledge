import type {
  OkDesktopBridge,
  OkShellWindowBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { QueryClient } from '@tanstack/react-query';
import type { RouterHistory } from '@tanstack/react-router';
import {
  hasAccountSessionEnded,
  keepPageWhenAccountSessionEnds,
  leaveDocumentAfterBrainSave,
} from '@/lib/brain-session-ended';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import {
  createDesktopClients,
  type LocalEndpointEventSocketClass,
  type LocalEndpointFetch,
} from '@/lib/data/clients/desktop-clients';
import { clients, installClients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { installDesktopLocalDiagnosticRecorder } from '@/lib/local-diagnostics/install-desktop-recorder';
import { pageAccountId } from '@/lib/page-account';
import { openBrainRootByOneForm } from '../brain-entry';
import { installLeavingKeyGate } from '../leaving-key-gate';
import { createShellRouter, type ShellRouter } from '../router';
import type { ShellWindowKind } from '../router-context';
import { recheckShellAccountSession } from '../shell-data';
import { signInWaiting } from './sign-in-action';
import { askThisComputerWhoIsSignedIn } from './this-computer-account';
import { windowBackgroundHost } from './window-background-host';
import { shellWindowKindOf } from './window-kind';
import { holdDesktopWindowRouter } from './window-router';
import { openStartTarget, receiveWindowTargets, type WindowTargetInbox } from './window-targets';

export interface DesktopWindowTransport {
  readonly fetch: LocalEndpointFetch;
  readonly WebSocket: LocalEndpointEventSocketClass;
}

export interface DesktopWindowStart {
  readonly bridge: OkDesktopBridge;
  readonly windowKind: ShellWindowKind;
  readonly router: ShellRouter;
  readonly targets: WindowTargetInbox | null;
}

export function shellWindowOf(bridge: OkDesktopBridge): OkShellWindowBridge {
  if (bridge.shellWindow === undefined)
    throw new Error('This desktop window has no shell window bridge.');
  return bridge.shellWindow;
}

export function installDesktopWindowClients(
  bridge: OkDesktopBridge,
  transport: DesktopWindowTransport,
): void {
  installClients(
    createDesktopClients({
      cloudServer: bridge.config.cloudServer,
      endpoint: shellWindowOf(bridge).localEndpoint,
      fetch: transport.fetch,
      WebSocket: transport.WebSocket,
      backgroundHost: windowBackgroundHost(bridge),
    }),
  );
}

function createDesktopWindowRouter(
  bridge: OkDesktopBridge,
  windowKind: ShellWindowKind,
  history: RouterHistory,
  targets: WindowTargetInbox | null,
): DesktopWindowStart {
  const router = createShellRouter({ clients: clients(), history, windowKind });
  holdDesktopWindowRouter(router);
  return { bridge, windowKind, router, targets };
}

export async function startDesktopWindowPage(
  bridge: OkDesktopBridge,
  history: RouterHistory,
  transport: DesktopWindowTransport,
): Promise<DesktopWindowStart> {
  openBrainRootByOneForm();
  const windowKind = shellWindowKindOf(bridge);
  installDesktopWindowClients(bridge, transport);
  installDesktopLocalDiagnosticRecorder();
  const configured = clients().kind === 'configured';
  if (configured)
    readSessionAgainOnSignals(
      queryClient,
      windowKind === 'lone-file' ? undefined : loadAgainWhenSignedInAgain,
    );
  installLeavingKeyGate();
  if (configured) keepPageWhenAccountSessionEnds(recheckShellAccountSession);
  const targets = windowKind === 'lone-file' ? null : receiveWindowTargets();
  const accountReady = configured ? askThisComputerWhoIsSignedIn() : undefined;
  await Promise.all([openStartTarget(windowKind, history, accountReady), accountReady]);
  return createDesktopWindowRouter(bridge, windowKind, history, targets);
}

export function readSessionAgainOnSignals(
  queries: QueryClient,
  afterRead: (queries: QueryClient) => void = () => {},
): () => void {
  return clients().signals.subscribe((signal) => {
    if (signal !== 'account' && signal !== 'resync') return;
    void readAgain(queries, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' }).then(() =>
      afterRead(queries),
    );
  });
}

function loadAgainWhenSignedInAgain(queries: QueryClient): void {
  if (!hasAccountSessionEnded() || signInWaiting()) return;
  const read = queries.getQueryState<SessionAnswer>(SIGNED_IN_SESSION_KEY);
  if (read?.status !== 'success' || read.data?.status !== 'signed-in') return;
  if (read.data.account.accountId !== pageAccountId()) return;
  leaveDocumentAfterBrainSave(() => window.location.reload(), 'reload');
}
