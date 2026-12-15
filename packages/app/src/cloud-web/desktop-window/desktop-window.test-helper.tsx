import type {
  BackgroundHostStatus,
  OkDesktopBridge,
  OkMenuAction,
  OkMenuActionOrigin,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import type { LoneFileSession, WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import { QueryClientProvider } from '@tanstack/react-query';
import { createBrowserHistory } from '@tanstack/react-router';
import { waitFor } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { StrictMode } from 'react';
import { expect, onTestFinished } from 'vitest';
import { TerminalWindowRoot } from '@/components/desktop-root-app';
import { LeaveRequestDialog } from '@/components/LeaveRequestDialog';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider as BaseTooltipProvider } from '@/components/ui/base-tooltip';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import {
  type DesktopBridgeStandIn,
  type DesktopBridgeStandInAnswers,
  installDesktopBridgeStandIn,
} from '@/lib/desktop-bridge-stand-in.test-helper';
import { startPageSessionAfresh } from '@/lib/page-session.test-helper';
import { OFFERED_PLANS, SIGN_UP_TRIALS } from '@/lib/plan-offers.test-helper';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { ShellRouter } from '../router';
import type { ShellWindowKind } from '../router-context';
import { DesktopWindowRoot } from './DesktopWindowRoot';
import { installDesktopWindowClients, startDesktopWindowPage } from './start-desktop-window';

export const DESKTOP_CLOUD_SERVER = 'https://cloud.example' as CloudServer;

export function answerDesktopAccount(
  endpoint: LocalEndpointStandIn,
  signedIn: () => boolean,
): void {
  endpoint.answerLocal('account.get', () =>
    signedIn()
      ? {
          kind: 'signed_in',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
          accountId: SETTINGS_API_ACCOUNT.userId,
          email: SETTINGS_API_ACCOUNT.email,
          saved: true,
        }
      : { kind: 'signed_out', cloudOrigin: DESKTOP_CLOUD_SERVER },
  );
  endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.get', () => SETTINGS_API_ACCOUNT);
  endpoint.answerCloud('brains.documents.lookup', () => {
    const { body, headers, status } = publicApiErrorEnvelope(
      'NOT_FOUND',
      'Project not found',
      undefined,
      { resource: 'brain' },
    );
    return new Response(body, { headers, status });
  });
  endpoint.answerCloud('me.notifications.list', () => ({
    items: [],
    nextCursor: null,
    totalCount: 0,
  }));
  endpoint.answerCloud('plans.list', () => ({ items: [...OFFERED_PLANS], nextCursor: null }));
  endpoint.answerCloud('trialOffers.list', () => ({
    items: [...SIGN_UP_TRIALS],
    nextCursor: null,
  }));
  endpoint.answerCloud('workspaces.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.invitations.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.joinableWorkspaces.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.sharedDocuments.list', () => ({ items: [], nextCursor: null }));
  endpoint.answerCloud('me.settings.themes.list', () => ({
    items: [],
    unusable: [],
    nextCursor: null,
  }));
}

export interface DesktopWindowOptions {
  readonly windowKind: ShellWindowKind;
  readonly startAddress?: string;
  readonly strictMode?: boolean;
  readonly startTarget?: WindowTarget;
  readonly loneFileSession?: LoneFileSession;
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly mcpWiring?: OkDesktopBridge['mcpWiring'];
  readonly terminal?: OkDesktopBridge['terminal'];
  readonly cloudFolder?: Pick<OkDesktopBridge['cloud'], 'getFolderState' | 'onFolderState'>;
  readonly cloudClose?: Pick<OkDesktopBridge['cloud'], 'onCloseBlocked' | 'decideClose'>;
  readonly prepare?: (endpoint: LocalEndpointStandIn) => void;
  readonly beforeStart?: (bridge: DesktopBridgeStandIn) => void;
  readonly startBackgroundProcess?: () => Promise<BackgroundHostStatus | null>;
  readonly members?: Partial<OkDesktopBridge>;
  readonly themeProvider?: boolean;
}

export interface OpenedDesktopWindow {
  readonly bridge: DesktopBridgeStandIn;
  readonly endpoint: LocalEndpointStandIn;
  readonly router: ShellRouter;
  readonly shownAt: (pathname: string) => Promise<void>;
  readonly sendMenuAction: (action: OkMenuAction) => void;
}

type MenuActionListener = (action: OkMenuAction, origin: OkMenuActionOrigin) => void;

export const DESKTOP_WINDOW_PLATFORM: OkDesktopBridge['platform'] = 'darwin';

function appMembers(
  endpoint: LocalEndpointStandIn,
  startBackgroundProcess: () => Promise<BackgroundHostStatus | null>,
  menuListeners: Set<MenuActionListener> = new Set(),
  terminal?: OkDesktopBridge['terminal'],
  cloudFolder?: DesktopWindowOptions['cloudFolder'],
  cloudClose?: DesktopWindowOptions['cloudClose'],
): Partial<OkDesktopBridge> {
  return {
    platform: DESKTOP_WINDOW_PLATFORM,
    config: {
      cloudServer: DESKTOP_CLOUD_SERVER,
      homeDirectory: '/Users/ada',
      ptyAvailable: terminal !== undefined,
    } as unknown as OkDesktopBridge['config'],
    ...(terminal === undefined ? {} : { terminal }),
    cloud: {
      backgroundHost: { ...endpoint.inputs.backgroundHost, start: startBackgroundProcess },
      onCloseBlocked: () => () => {},
      convertStatus: async () => null,
      onLocalFilesChanged: () => () => {},
      ...cloudFolder,
      ...cloudClose,
    } as unknown as OkDesktopBridge['cloud'],
    onMenuAction: (listener) => {
      menuListeners.add(listener);
      return () => {
        menuListeners.delete(listener);
      };
    },
    signalThemeApplied: () => {},
    editor: { notifyViewMenuStateChanged: () => {} } as unknown as OkDesktopBridge['editor'],
  };
}

function installedBridge(): OkDesktopBridge {
  const desktopBridge = window.okDesktop;
  if (desktopBridge === undefined) throw new Error('The bridge stand-in installed no bridge.');
  return desktopBridge;
}

export async function openDesktopWindow(
  options: DesktopWindowOptions,
): Promise<OpenedDesktopWindow> {
  startPageSessionAfresh();
  const endpoint = createLocalEndpointStandIn();
  options.prepare?.(endpoint);
  const menuListeners = new Set<MenuActionListener>();
  const bridge = installDesktopBridgeStandIn({
    windowKind: options.windowKind,
    localEndpoint: endpoint.inputs.endpoint,
    ...(options.startTarget === undefined ? {} : { startTarget: options.startTarget }),
    ...(options.loneFileSession === undefined ? {} : { loneFileSession: options.loneFileSession }),
    answers: options.answers ?? {},
    otherMembers: {
      ...appMembers(
        endpoint,
        options.startBackgroundProcess ?? (async () => null),
        menuListeners,
        options.terminal,
        options.cloudFolder,
        options.cloudClose,
      ),
      ...(options.mcpWiring === undefined ? {} : { mcpWiring: options.mcpWiring }),
      ...options.members,
    },
  });
  options.beforeStart?.(bridge);
  const desktopBridge = installedBridge();
  const previousAddress = window.location.href;
  window.history.replaceState(null, '', options.startAddress ?? '/');
  const history = createBrowserHistory();
  onTestFinished(() => {
    history.destroy();
    window.history.replaceState(null, '', previousAddress);
    toast.clearAll();
  });
  const start = await startDesktopWindowPage(desktopBridge, history, {
    fetch: endpoint.inputs.fetch,
    WebSocket: endpoint.inputs.WebSocket,
  });
  const tree = (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <BaseTooltipProvider>
          <DesktopWindowRoot start={start} />
          <BaseToaster />
          <LeaveRequestDialog />
        </BaseTooltipProvider>
      </TooltipProvider>
    </QueryClientProvider>
  );
  const page = options.strictMode ? <StrictMode>{tree}</StrictMode> : tree;
  renderWithI18n(
    options.themeProvider ? (
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        {page}
      </ThemeProvider>
    ) : (
      page
    ),
  );
  return {
    bridge,
    endpoint,
    router: start.router,
    shownAt: (pathname) =>
      waitFor(() => expect(start.router.state.resolvedLocation?.pathname).toBe(pathname)),
    sendMenuAction: (action) => {
      for (const listener of menuListeners) listener(action, { launcherBorne: false });
    },
  };
}

export interface OpenedTerminalWindow {
  readonly bridge: DesktopBridgeStandIn;
  readonly endpoint: LocalEndpointStandIn;
  readonly container: HTMLElement;
  readonly sessionListReads: () => number;
}

export type TerminalWindowOptions = Pick<
  DesktopWindowOptions,
  'prepare' | 'terminal' | 'cloudFolder'
>;

export function openTerminalWindow(options: TerminalWindowOptions = {}): OpenedTerminalWindow {
  startPageSessionAfresh();
  const endpoint = createLocalEndpointStandIn();
  const prepare = options.prepare ?? ((standIn) => answerDesktopAccount(standIn, () => false));
  prepare(endpoint);
  let sessionListReads = 0;
  const listSessions: OkDesktopBridge['terminal']['list'] =
    options.terminal?.list ?? (() => new Promise(() => {}));
  const terminal = {
    ...options.terminal,
    list: () => {
      sessionListReads += 1;
      return listSessions();
    },
  } as unknown as OkDesktopBridge['terminal'];
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'terminal',
    localEndpoint: endpoint.inputs.endpoint,
    otherMembers: {
      ...appMembers(
        endpoint,
        async () => null,
        undefined,
        options.terminal === undefined ? undefined : terminal,
        options.cloudFolder,
      ),
      terminal,
      editor: { notifyViewMenuStateChanged: () => {} } as unknown as OkDesktopBridge['editor'],
    },
  });
  const desktopBridge = installedBridge();
  installDesktopWindowClients(desktopBridge, endpoint.inputs);
  const { container } = renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider attribute="class" defaultTheme="system" enableSystem storageKey="ok-theme-v1">
        <TooltipProvider>
          <BaseTooltipProvider>
            <TerminalWindowRoot bridge={desktopBridge} />
          </BaseTooltipProvider>
        </TooltipProvider>
      </ThemeProvider>
    </QueryClientProvider>,
  );
  return { bridge, endpoint, container, sessionListReads: () => sessionListReads };
}
