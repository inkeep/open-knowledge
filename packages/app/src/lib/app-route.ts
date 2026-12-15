import {
  CLOUD_PAGE_ESCAPE,
  CLOUD_PAGES_PATH,
  cloudPageAddress,
  isCloudBrainPath,
} from '@inkeep/openknowledge-core/cloud-brain-url';
import { useSyncExternalStore } from 'react';
import { isLocalBrainPath } from '@/cloud-web/this-computer-paths';
import { brainScopeFromPath, getBrainScope, subscribeBrainScope } from './brain-scope';
import {
  brainSettingsSectionOf,
  carryBrainSettings,
  searchWithoutBrainSettings,
} from './brain-settings-address';
import {
  ASSET_HASH_PREFIX,
  SKILL_FILE_HASH_PREFIX,
  SKILL_PREVIEW_HASH_PREFIX,
  SKILLS_HASH_PREFIX,
} from './hash-route-prefixes';

const ROUTE_STATE_KEY = '__okRoute';
const ROUTER_INDEX_STATE_KEY = '__TSR_index';
const ROUTE_ADDRESS_STATE_KEY = '__okRouteAddress';
const ROUTE_CHANGE_EVENT = 'ok:route-change';
const ROUTE_SYNC_EVENT = 'ok:route-sync';
const ROUTE_SNAPSHOT_EVENTS = ['hashchange', 'popstate', ROUTE_CHANGE_EVENT, ROUTE_SYNC_EVENT];
const SETTINGS_VIEW = 'settings';

const APP_VIEW_PATHS = [
  [SKILL_PREVIEW_HASH_PREFIX, 'skills/preview/'],
  [SKILL_FILE_HASH_PREFIX, 'skills/file/'],
  [SKILLS_HASH_PREFIX, 'skills'],
] as const;

interface RouteAddress {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}

type HistoryState = Record<string, unknown>;

function isHistoryState(value: unknown): value is HistoryState {
  return typeof value === 'object' && value !== null;
}

function pagesBrainOf(brainPath: string | null): string | null {
  return brainPath === null || isCloudBrainPath(brainPath) || isLocalBrainPath(brainPath)
    ? null
    : brainPath;
}

function pagesBrain(): string | null {
  if (typeof window === 'undefined') return null;
  return pagesBrainOf(getBrainScope().brainPath);
}

function isPageRoute(route: string): boolean {
  return route === '' || route.startsWith('#/');
}

function addressWithoutHash(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function cloudAddressOfRoute(brainPath: string, route: string): string {
  if (route === '') return `${brainPath}/`;
  if (!route.startsWith('#/')) return addressWithoutHash();
  for (const [prefix, path] of APP_VIEW_PATHS) {
    if (route.startsWith(prefix)) {
      return `${brainPath}${CLOUD_PAGES_PATH}${path}${route.slice(prefix.length)}`;
    }
  }
  const body = route.startsWith(ASSET_HASH_PREFIX)
    ? route.slice(ASSET_HASH_PREFIX.length)
    : route.slice(2);
  return cloudPageAddress(brainPath, `#/${body}`);
}

function appViewRoute(tail: string): string | null {
  const lower = tail.toLowerCase();
  for (const [prefix, path] of APP_VIEW_PATHS) {
    if (lower === path || lower.startsWith(path.endsWith('/') ? path : `${path}/`)) {
      return `${prefix}${tail.slice(path.length)}`;
    }
  }
  return null;
}

function isPagesPath(brainPath: string, pathname: string): boolean {
  return pathname === `${brainPath}/~` || pathname.startsWith(`${brainPath}${CLOUD_PAGES_PATH}`);
}

export function isSettingsTail(tail: string): boolean {
  return tail.split('/', 1)[0]?.toLowerCase() === SETTINGS_VIEW;
}

export function routeOfBrainAddress(brainPath: string, address: RouteAddress): string {
  const { pathname, hash } = address;
  const search = searchWithoutBrainSettings(address.search);
  if (pathname !== brainPath && !pathname.startsWith(`${brainPath}/`)) return '';
  const relative = pathname.slice(brainPath.length);
  if (relative === '' || relative === '/') {
    if (hash !== '') return hash;
    return search === '' ? '' : `#/${search}`;
  }
  if (!isPagesPath(brainPath, pathname)) return '';
  const tail = relative.slice(CLOUD_PAGES_PATH.length);
  const suffix = `${search}${hash}`;
  if (tail === '') return `#/${suffix}`;
  if (tail.startsWith(`${CLOUD_PAGE_ESCAPE}/`))
    return `#/${tail.slice(CLOUD_PAGE_ESCAPE.length + 1)}${suffix}`;
  const view = appViewRoute(tail);
  if (view !== null) return `${view}${suffix}`;
  if (isSettingsTail(tail)) return '';
  return `#/${tail}${suffix}`;
}

export function siteAddress(address: string): string {
  const url = new URL(address, window.location.href);
  return `${url.pathname}${url.search}${url.hash}`;
}

function currentAddress(): string {
  const { pathname, search, hash } = window.location;
  return `${pathname}${search}${hash}`;
}

function stateRoute(): string | null {
  const state: unknown = window.history.state;
  if (!isHistoryState(state)) return null;
  const route = state[ROUTE_STATE_KEY];
  if (typeof route !== 'string' || state[ROUTE_ADDRESS_STATE_KEY] !== currentAddress()) return null;
  return route;
}

export function settingsAddressShown(): boolean {
  const brainPath = pagesBrain();
  if (brainPath === null) return false;
  const { pathname } = window.location;
  const pagesPrefix = `${brainPath}${CLOUD_PAGES_PATH}`;
  return pathname.startsWith(pagesPrefix) && isSettingsTail(pathname.slice(pagesPrefix.length));
}

export function pageRoutesInPath(): boolean {
  return pagesBrain() !== null;
}

export function routeInBrain(brainPath: string | null): string {
  if (typeof window === 'undefined') return '';
  const pagesPath = pagesBrainOf(brainPath);
  if (pagesPath === null) return window.location.hash;
  return stateRoute() ?? routeOfBrainAddress(pagesPath, window.location);
}

export function currentRoute(): string {
  if (typeof window === 'undefined') return '';
  return routeInBrain(getBrainScope().brainPath);
}

function subscribeRouteSnapshot(listener: () => void): () => void {
  for (const event of ROUTE_SNAPSHOT_EVENTS) window.addEventListener(event, listener);
  const unsubscribeScope = subscribeBrainScope(listener);
  return () => {
    for (const event of ROUTE_SNAPSHOT_EVENTS) window.removeEventListener(event, listener);
    unsubscribeScope();
  };
}

export function useCurrentRoute(): string {
  return useSyncExternalStore(subscribeRouteSnapshot, currentRoute, () => '');
}

export function routeHref(route: string): string {
  const brainPath = pagesBrain();
  return brainPath === null ? route : cloudAddressOfRoute(brainPath, route);
}

export function hrefOfRoute(route: string | null): string | null {
  return route === null ? null : routeHref(route);
}

export function brainAddressOfRoute(brainPath: string, route: string): string {
  return isPageRoute(route) ? cloudAddressOfRoute(brainPath, route) : `${brainPath}/${route}`;
}

export function routeOfLinkHref(href: string): string | null {
  if (href.startsWith('#/')) return href;
  const brainPath = pagesBrain();
  if (brainPath === null) return null;
  let url: URL;
  try {
    url = new URL(href, window.location.href);
  } catch {
    return null;
  }
  if (url.origin !== window.location.origin) return null;
  const inPages =
    isPagesPath(brainPath, url.pathname) ||
    ((url.pathname === brainPath || url.pathname === `${brainPath}/`) && url.search !== '');
  if (!inPages) return null;
  const route = routeOfBrainAddress(brainPath, url);
  return route === '' ? null : route;
}

function routeState(state: unknown, route: string | null, address: string): HistoryState {
  const next: HistoryState = isHistoryState(state) ? { ...state } : {};
  delete next[ROUTE_STATE_KEY];
  delete next[ROUTE_ADDRESS_STATE_KEY];
  if (route === null) return next;
  return { ...next, [ROUTE_STATE_KEY]: route, [ROUTE_ADDRESS_STATE_KEY]: address };
}

function withRouterEntry(state: HistoryState): HistoryState {
  const index: unknown = window.history.state?.[ROUTER_INDEX_STATE_KEY];
  if (typeof index !== 'number') return state;
  const key = crypto.randomUUID();
  return { ...state, [ROUTER_INDEX_STATE_KEY]: index + 1, key, __TSR_key: key };
}

const SETTINGS_OPENED_HERE_STATE_KEY = 'brainSettingsOpenedHere';

function settingsNotOpenedHere(state: HistoryState): HistoryState {
  return { ...state, [SETTINGS_OPENED_HERE_STATE_KEY]: false };
}

function writeCloudRoute(
  brainPath: string,
  mode: 'push' | 'replace',
  route: string,
  state: unknown,
  navigates: boolean,
  keepsSettings = true,
): void {
  if (brainScopeFromPath(window.location.pathname).brainPath !== brainPath) return;
  const previousRoute = currentRoute();
  const keepsPage = route === '' && !isPageRoute(previousRoute);
  const settingsOpen = brainSettingsSectionOf(window.location.search) !== null;
  const routeAddress = cloudAddressOfRoute(brainPath, route);
  const address = siteAddress(
    keepsPage
      ? addressWithoutHash()
      : keepsSettings
        ? carryBrainSettings(routeAddress, window.location.search)
        : routeAddress,
  );
  const next = routeState(state, keepsPage ? null : route, address);
  if (mode === 'push' && settingsOpen && keepsSettings && !keepsPage) {
    closeBrainSettingsInAddress();
    window.history.pushState(withRouterEntry(settingsNotOpenedHere(next)), '', address);
  } else if (mode === 'push') window.history.pushState(withRouterEntry(next), '', address);
  else window.history.replaceState(next, '', address);
  if (!navigates) {
    window.dispatchEvent(new Event(ROUTE_SYNC_EVENT));
    return;
  }
  queueMicrotask(() => notifyRouteChange(previousRoute));
}

export function notifyRouteChange(previousRoute: string): void {
  window.dispatchEvent(new CustomEvent<string>(ROUTE_CHANGE_EVENT, { detail: previousRoute }));
}

export function announceRouterNavigation(previousRoute: string): void {
  if (currentRoute() !== previousRoute) notifyRouteChange(previousRoute);
}

function pushHashRoute(route: string): void {
  if (brainSettingsSectionOf(window.location.search) === null) {
    window.location.hash = route;
    return;
  }
  const target = new URL(route, window.location.href);
  if (target.hash === window.location.hash) return;
  const address = currentAddress();
  closeBrainSettingsInAddress();
  window.history.pushState(settingsNotOpenedHere({}), '', address);
  window.location.replace(`${addressWithoutHash()}${target.hash || '#'}`);
}

export function pushRoute(route: string): void {
  const brainPath = pagesBrain();
  if (brainPath === null) {
    pushHashRoute(route);
    return;
  }
  if (route === currentRoute()) return;
  writeCloudRoute(brainPath, 'push', route, null, true);
}

export function closeBrainSettingsInAddress(): void {
  if (typeof window === 'undefined' || brainSettingsSectionOf(window.location.search) === null)
    return;
  const { pathname, search, hash } = window.location;
  const state: unknown = window.history.state;
  window.history.replaceState(
    settingsNotOpenedHere(isHistoryState(state) ? state : {}),
    '',
    `${pathname}${searchWithoutBrainSettings(search)}${hash}`,
  );
}

export function pushRouteClosingSettings(route: string): void {
  const brainPath = pagesBrain();
  if (brainPath === null) {
    closeBrainSettingsInAddress();
    window.location.hash = route;
    return;
  }
  writeCloudRoute(brainPath, 'push', route, null, true, false);
}

export function replaceRoute(route: string): void {
  const brainPath = pagesBrain();
  if (brainPath === null) {
    window.location.replace(route);
    return;
  }
  if (route === currentRoute()) return;
  writeCloudRoute(brainPath, 'replace', route, window.history.state, true);
}

export function writeRouteWithoutNavigation(
  mode: 'push' | 'replace',
  route: string,
  state: HistoryState,
): void {
  const brainPath = pagesBrain();
  if (brainPath === null) {
    const url = `${addressWithoutHash()}${route}`;
    if (mode === 'push' && brainSettingsSectionOf(window.location.search) !== null) {
      closeBrainSettingsInAddress();
      window.history.pushState(settingsNotOpenedHere(state), '', url);
    } else if (mode === 'push') window.history.pushState(state, '', url);
    else window.history.replaceState(state, '', url);
    window.dispatchEvent(new Event(ROUTE_SYNC_EVENT));
    return;
  }
  writeCloudRoute(brainPath, mode, route, state, false);
}

export function dropDialogRoute(): void {
  const brainPath = pagesBrain();
  if (brainPath === null) {
    window.history.replaceState(window.history.state, '', addressWithoutHash());
    window.dispatchEvent(new Event(ROUTE_SYNC_EVENT));
    return;
  }
  if (isPageRoute(currentRoute())) return;
  writeCloudRoute(brainPath, 'replace', '', window.history.state, false);
}

export function subscribeRoute(listener: (previousRoute: string) => void): () => void {
  let last = currentRoute();
  const onHashChange = () => {
    if (pagesBrain() !== null) return;
    const previous = last;
    last = currentRoute();
    listener(previous);
  };
  const onPopState = () => {
    if (pagesBrain() === null) return;
    const next = currentRoute();
    if (next === last) return;
    const previous = last;
    last = next;
    listener(previous);
  };
  const onRouteChange = (event: Event) => {
    const { detail } = event as CustomEvent<string>;
    last = currentRoute();
    listener(detail);
  };
  const onSync = () => {
    last = currentRoute();
  };
  window.addEventListener('hashchange', onHashChange);
  window.addEventListener('popstate', onPopState);
  window.addEventListener(ROUTE_CHANGE_EVENT, onRouteChange);
  window.addEventListener(ROUTE_SYNC_EVENT, onSync);
  return () => {
    window.removeEventListener('hashchange', onHashChange);
    window.removeEventListener('popstate', onPopState);
    window.removeEventListener(ROUTE_CHANGE_EVENT, onRouteChange);
    window.removeEventListener(ROUTE_SYNC_EVENT, onSync);
  };
}
