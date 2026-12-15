import { brainFileAtAddress, isAppShellAddress } from '@inkeep/openknowledge-core';
import { checkOutboundUrl } from './shell-allowlist.ts';

export interface RegisteredWindow {
  readonly localServerOrigin: string | null;
}

export interface NavigationRequest {
  readonly event: 'navigation';
  readonly url: string;
  readonly startedByAppPage: boolean;
}

export interface NewWindowRequest {
  readonly event: 'new-window';
  readonly url: string;
  readonly windowUrl: string;
}

export type WindowRefusal =
  | 'unregistered-window'
  | 'local-server-api'
  | 'app-address-in-new-window'
  | 'project-file-in-new-window'
  | 'not-a-web-address'
  | 'not-started-by-app-page'
  | 'not-handed-to-system';

export type WindowRuleDecision =
  | { readonly kind: 'proceed' }
  | { readonly kind: 'move-within'; readonly fragment: string }
  | { readonly kind: 'open-file'; readonly relPath: string }
  | { readonly kind: 'hand-to-system' }
  | { readonly kind: 'refuse'; readonly reason: WindowRefusal };

export type NavigationDecision = Exclude<WindowRuleDecision, { readonly kind: 'move-within' }>;

export type NewWindowDecision = Exclude<
  WindowRuleDecision,
  { readonly kind: 'proceed' } | { readonly kind: 'open-file' }
>;

type Proceed = Extract<WindowRuleDecision, { readonly kind: 'proceed' }>;
type MoveWithin = Extract<WindowRuleDecision, { readonly kind: 'move-within' }>;
type OpenFile = Extract<WindowRuleDecision, { readonly kind: 'open-file' }>;
type HandToSystem = Extract<WindowRuleDecision, { readonly kind: 'hand-to-system' }>;
type Refuse = Extract<WindowRuleDecision, { readonly kind: 'refuse' }>;

const PROCEED: Proceed = { kind: 'proceed' };

const HAND_TO_SYSTEM: HandToSystem = { kind: 'hand-to-system' };

function refuse(reason: WindowRefusal): Refuse {
  return { kind: 'refuse', reason };
}

function onLocalServer(appWindow: RegisteredWindow, url: string): URL | null {
  if (appWindow.localServerOrigin === null) return null;
  const parsed = URL.parse(url);
  return parsed?.origin === appWindow.localServerOrigin ? parsed : null;
}

function localServerFile(appWindow: RegisteredWindow, url: string): OpenFile | null {
  const relPath = brainFileAtAddress(appWindow.localServerOrigin, url);
  return relPath === null ? null : { kind: 'open-file', relPath };
}

function isLocalServerApi(appWindow: RegisteredWindow, url: string): boolean {
  const onServer = onLocalServer(appWindow, url);
  return (
    onServer !== null && (onServer.pathname === '/api' || onServer.pathname.startsWith('/api/'))
  );
}

function sameDocumentRoute(url: string, windowUrl: string): MoveWithin | null {
  const target = URL.parse(url);
  const current = URL.parse(windowUrl);
  if (target === null || current === null || !target.hash.startsWith('#/')) return null;
  const fragment = target.hash;
  target.hash = '';
  current.hash = '';
  return target.href === current.href ? { kind: 'move-within', fragment } : null;
}

function isWebAddress(url: string): boolean {
  const protocol = URL.parse(url)?.protocol;
  return protocol === 'http:' || protocol === 'https:';
}

function outsideTheApp(url: string): HandToSystem | Refuse {
  return checkOutboundUrl(url).ok ? HAND_TO_SYSTEM : refuse('not-handed-to-system');
}

function decideNavigation(
  appWindow: RegisteredWindow,
  request: NavigationRequest,
): NavigationDecision {
  const { url } = request;
  if (isAppShellAddress(url)) return PROCEED;
  const file = localServerFile(appWindow, url);
  if (file !== null) return request.startedByAppPage ? file : refuse('not-started-by-app-page');
  if (isLocalServerApi(appWindow, url)) return refuse('local-server-api');
  if (!request.startedByAppPage && !isWebAddress(url)) return refuse('not-started-by-app-page');
  return outsideTheApp(url);
}

function decideNewWindow(
  appWindow: RegisteredWindow,
  request: NewWindowRequest,
): NewWindowDecision {
  if (localServerFile(appWindow, request.url) !== null) {
    return refuse('project-file-in-new-window');
  }
  const route = sameDocumentRoute(request.url, request.windowUrl);
  if (route !== null) return route;
  if (isAppShellAddress(request.url)) return refuse('app-address-in-new-window');
  return isWebAddress(request.url) ? HAND_TO_SYSTEM : refuse('not-a-web-address');
}

export function decideWindowRequest(
  appWindow: RegisteredWindow | undefined,
  request: NavigationRequest,
): NavigationDecision;
export function decideWindowRequest(
  appWindow: RegisteredWindow | undefined,
  request: NewWindowRequest,
): NewWindowDecision;
export function decideWindowRequest(
  appWindow: RegisteredWindow | undefined,
  request: NavigationRequest | NewWindowRequest,
): NavigationDecision | NewWindowDecision {
  if (appWindow === undefined) return refuse('unregistered-window');
  return request.event === 'navigation'
    ? decideNavigation(appWindow, request)
    : decideNewWindow(appWindow, request);
}
