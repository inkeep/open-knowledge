import { isCloudWebShell } from '@inkeep/openknowledge-core/launcher-shell';
import { brainPathPrefix } from '@inkeep/openknowledge-core/utils/asset-href';
import { preloadSurfacesSavedForOffline } from '@/lib/lazy-with-preload';

const SCRIPT_URL = '/offline-sw.js';
const SCOPE = '/';
const LATE_WARM_DELAY_MS = 15_000;
const RESOURCE_TIMING_BUFFER_SIZE = 5_000;
// precedent #project-scope-as-one-unit app-wide: this page's code assets are shared across project switches.
const observedAssetUrls = new Set<string>();
// precedent #project-scope-as-one-unit app-wide: the page's resource observer must survive project switches.
let resourceObserver: PerformanceObserver | undefined;

function brainShellPath(): string | null {
  if (typeof window === 'undefined') return null;
  const pathname: unknown = window.location?.pathname;
  if (typeof pathname !== 'string') return null;
  const prefix = brainPathPrefix(pathname);
  if (prefix === null) return null;
  const rest = pathname.slice(prefix.length);
  const opensShell = rest === '' || rest === '/' || rest === '/~' || rest.startsWith('/~/');
  return opensShell ? `${prefix}/` : null;
}

function serviceWorkerContainer(): ServiceWorkerContainer | null {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return null;
  return navigator.serviceWorker;
}

function isStaticAssetUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === window.location.origin &&
      (url.pathname.startsWith('/assets/') ||
        url.pathname.startsWith('/excalidraw-assets/') ||
        url.pathname === '/favicon.svg')
    );
  } catch {
    return false;
  }
}

function rememberAssetUrls(entries: PerformanceEntry[]): void {
  for (const entry of entries) {
    if (isStaticAssetUrl(entry.name)) observedAssetUrls.add(entry.name);
  }
}

function observeLoadedAssets(): void {
  if (typeof PerformanceObserver === 'undefined' || resourceObserver !== undefined) return;
  resourceObserver = new PerformanceObserver((list) => rememberAssetUrls(list.getEntries()));
  resourceObserver.observe({ type: 'resource', buffered: true });
}

function loadedAssetUrls(): string[] {
  if (typeof performance === 'undefined') return [];
  if (resourceObserver !== undefined) rememberAssetUrls(resourceObserver.takeRecords());
  rememberAssetUrls(performance.getEntriesByType('resource'));
  return [...observedAssetUrls];
}

function offlineContainer(): ServiceWorkerContainer | null {
  if (typeof window === 'undefined' || window.okDesktop !== undefined) return null;
  if (!window.isSecureContext) return null;
  return serviceWorkerContainer();
}

function warm(registration: ServiceWorkerRegistration, shell: string): void {
  registration.active?.postMessage({ type: 'warm', shell, urls: loadedAssetUrls() });
}

function warmLater(registration: ServiceWorkerRegistration, shell: string): void {
  setTimeout(() => {
    void preloadSurfacesSavedForOffline().then(() => warm(registration, shell));
  }, LATE_WARM_DELAY_MS);
}

export function registerOfflineServiceWorker(): void {
  const container = offlineContainer();
  if (container === null) return;
  const shell = brainShellPath();
  if (shell === null && !isCloudWebShell(document)) return;
  observeLoadedAssets();
  performance.setResourceTimingBufferSize?.(RESOURCE_TIMING_BUFFER_SIZE);
  void container
    .register(SCRIPT_URL, { scope: SCOPE })
    .then(() => container.ready)
    .then((registration) => {
      if (shell === null) return;
      warm(registration, shell);
      warmLater(registration, shell);
    })
    .catch((error: unknown) => {
      console.warn('[offline] service worker registration failed', error);
    });
}

export function warmLoadedOfflineAssets(): void {
  const container = offlineContainer();
  const shell = brainShellPath();
  if (container === null || shell === null) return;
  void container.ready.then((registration) => warm(registration, shell));
}

export function saveEnteredBrainForOffline(brainPath: string): void {
  const container = offlineContainer();
  if (container === null) return;
  void container.ready.then((registration) => {
    warm(registration, `${brainPath}/`);
    warmLater(registration, `${brainPath}/`);
  });
}
