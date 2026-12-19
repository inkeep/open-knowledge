import { APP_SHELL_ORIGIN, APP_SHELL_SCHEME } from '@inkeep/openknowledge-core';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import type { BrowserWindowConstructorOptions, PermissionRequest, WebPreferences } from 'electron';
import type { OkDesktopWindowKind } from '../../shared/bridge-contract.ts';
import { windowKindArg } from '../../shared/window-kind-arg.ts';
import {
  type DisplayCaptureFrame,
  type DisplayCaptureLogger,
  type DisplayCaptureSession,
  installOwnWindowDisplayCapture,
} from '../display-capture.ts';
import { EMBED_HOST_PATTERNS, rewriteEmbedRequestHeaders } from '../embed-referer.ts';
import {
  type CertificateVerifyingSession,
  type DeliveredLocalEndpointCertificate,
  installLocalEndpointCertificatePin,
} from '../local-endpoint-certificate-pin.ts';
import type { AppAddressHandler } from './dev-server.ts';
import {
  type AppWindow,
  type AppWindowHandle,
  type AppWindowId,
  type AppWindowRegistry,
  createAppWindowRegistry,
} from './registry.ts';
import {
  attachWindowRule,
  type LocalServerShown,
  type WindowRuleContents,
  type WindowRuleDeps,
} from './window-rule-listeners.ts';

export const APP_SESSION_PARTITION = 'persist:ok-app';

export const APP_ROOT_URL = `${APP_SHELL_ORIGIN}/`;

type RequestHeaders = Record<string, string | string[]>;

export interface AppAddressSession {
  readonly protocol: { handle(scheme: string, handler: AppAddressHandler): void };
}

interface EmbedRefererSession {
  readonly webRequest: {
    onBeforeSendHeaders(
      filter: { urls: string[] },
      listener: (
        details: { readonly requestHeaders: RequestHeaders },
        callback: (response: { requestHeaders: RequestHeaders }) => void,
      ) => void,
    ): void;
  };
}

type PermissionRequestHandler = (
  contents: unknown,
  permission: string,
  callback: (granted: boolean) => void,
  details: PermissionRequest,
) => void;

interface PermissionRequestSession {
  setPermissionRequestHandler(handler: PermissionRequestHandler): void;
}

export type AppSession<Frame extends DisplayCaptureFrame> = AppAddressSession &
  CertificateVerifyingSession &
  EmbedRefererSession &
  PermissionRequestSession &
  DisplayCaptureSession<Frame>;

export interface LoadableAppWindow extends AppWindowHandle {
  loadURL(url: string): Promise<void>;
  on(event: 'closed' | 'focus', listener: () => void): void;
}

export type AppWindowOptions = Omit<BrowserWindowConstructorOptions, 'show' | 'webPreferences'>;

export type AppWindowConstruction<S> = AppWindowOptions & {
  readonly show: false;
  readonly webPreferences: Omit<WebPreferences, 'session' | 'partition'> & { readonly session: S };
};

export interface AppWindowRequest<W> {
  readonly kind: OkDesktopWindowKind;
  readonly options: AppWindowOptions;
  readonly target?: WindowTarget;
  readonly prepare?: (window: W) => void;
}

export interface MadeAppWindow<W> {
  readonly id: AppWindowId;
  readonly window: W;
  readonly loaded: Promise<void>;
}

export interface AppWindows<W extends AppWindowHandle> {
  readonly registry: AppWindowRegistry<W>;
  createWindow(request: AppWindowRequest<W>): MadeAppWindow<W>;
}

interface RuleContents extends WindowRuleContents {
  readonly session: unknown;
}

export interface AppWindowsDeps<
  W extends LoadableAppWindow,
  S extends AppSession<Frame>,
  Frame extends DisplayCaptureFrame,
> {
  readonly session: S;
  readonly appAddress: AppAddressHandler;
  readonly deliveredCertificate: () => DeliveredLocalEndpointCertificate;
  readonly displayCapture: {
    readonly ownsFrame: (frame: Frame) => boolean;
    readonly logger: DisplayCaptureLogger;
  };
  readonly onWebContentsCreated: (listener: (contents: RuleContents) => void) => void;
  readonly windowRule: Omit<WindowRuleDeps, 'shows'> & {
    readonly localServer: (appWindow: AppWindow<W>) => LocalServerShown | null;
  };
  readonly newWindow: (construction: AppWindowConstruction<S>) => W;
  readonly preload: string;
  readonly baseWebPreferences: Omit<WebPreferences, 'session' | 'partition' | 'preload'>;
  readonly runtimeArguments: () => readonly string[];
  readonly showGate: { register(window: W, opts: { kind: OkDesktopWindowKind }): () => void };
  readonly logLoadFailure: (kind: OkDesktopWindowKind, err: unknown) => void;
}

function installEmbedRefererRewriter(session: EmbedRefererSession): void {
  // STOP: the one blocking request listener on the app session. Which loads it lists decides which wait on main, so no listener here lists fetches; Electron keeps one listener per event per session, so a second onBeforeSendHeaders replaces this one and embeds lose their Referer.
  session.webRequest.onBeforeSendHeaders(
    { urls: [...EMBED_HOST_PATTERNS] },
    (details, callback) => {
      callback({ requestHeaders: rewriteEmbedRequestHeaders(details.requestHeaders) });
    },
  );
}

function installSystemHandOverRefusal(session: PermissionRequestSession): void {
  // STOP: the one permission handler on the app session. It refuses every openExternal and notifications request, so an address reaches the system and a notification reaches the desktop only through main, and grants every other permission; a second setPermissionRequestHandler on this session replaces it, and a permission check handler would replace Electron's default check answers for every permission.
  session.setPermissionRequestHandler((_contents, permission, callback) => {
    callback(permission !== 'openExternal' && permission !== 'notifications');
  });
}

export function installAppWindows<
  W extends LoadableAppWindow,
  S extends AppSession<Frame>,
  Frame extends DisplayCaptureFrame,
>(deps: AppWindowsDeps<W, S, Frame>): AppWindows<W> {
  const writer = createAppWindowRegistry<W>();
  const { registry } = writer;
  const { localServer, ...ruleDeps } = deps.windowRule;

  deps.onWebContentsCreated((contents) => {
    if (contents.session !== deps.session) return;
    attachWindowRule(contents, {
      ...ruleDeps,
      shows: (webContentsId) => {
        const appWindow = registry.byWebContents(webContentsId);
        return appWindow === undefined ? undefined : { localServer: localServer(appWindow) };
      },
    });
  });
  deps.session.protocol.handle(APP_SHELL_SCHEME, deps.appAddress);
  installLocalEndpointCertificatePin(deps.session, deps.deliveredCertificate);
  installEmbedRefererRewriter(deps.session);
  installSystemHandOverRefusal(deps.session);
  installOwnWindowDisplayCapture(deps.session, deps.displayCapture);

  return {
    registry,
    createWindow(request) {
      const window = deps.newWindow({
        ...request.options,
        show: false,
        webPreferences: {
          ...deps.baseWebPreferences,
          session: deps.session,
          preload: deps.preload,
          additionalArguments: [windowKindArg(request.kind), ...deps.runtimeArguments()],
        },
      });
      const appWindow = writer.add(window, request.kind, request.target ?? null);
      window.on('focus', () => writer.focused(appWindow.id));
      window.on('closed', () => writer.closed(appWindow.id));
      request.prepare?.(window);
      window.on('closed', deps.showGate.register(window, { kind: request.kind }));
      const loaded = window.loadURL(APP_ROOT_URL);
      loaded.catch((err: unknown) => deps.logLoadFailure(request.kind, err));
      return { id: appWindow.id, window, loaded };
    },
  };
}
