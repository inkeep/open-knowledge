import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { isDesktopPage } from './brain-capabilities';
import { readShownBrainServer } from './brain-server-facts';

const listeners = new Set<() => void>();
// precedent #project-scope-as-one-unit app-wide: how many times this page's browser has reported going offline; every project on the page shares the browser's network.
let offlineReports = 0;
// precedent #project-scope-as-one-unit app-wide: whether this page's server answered since the browser last reported going offline; every project on the page reaches the same server.
let serverAnswered = false;
// precedent #project-scope-as-one-unit app-wide: the offline report this page's own request to its server was sent after, while that request is unanswered or once the server answered it; every project on the page reaches the same server.
let askedAfterReport: number | undefined;

export interface ServerExchange {
  readonly offlineReportsAtStart: number;
}

export function browserReportsOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function offlineWithoutServer(): boolean {
  return browserReportsOffline() && !serverAnswered;
}

function publish(): void {
  for (const listener of listeners) listener();
}

export function beginServerExchange(): ServerExchange {
  return { offlineReportsAtStart: offlineReports };
}

function askServer(): void {
  if (!browserReportsOffline() || askedAfterReport === offlineReports) return;
  const report = offlineReports;
  askedAfterReport = report;
  const forgetAsk = () => {
    if (askedAfterReport === report) askedAfterReport = undefined;
  };
  if (!isDesktopPage()) {
    fetch('/api/server-info', { cache: 'no-store' }).then(
      (response) => response.body?.cancel(),
      forgetAsk,
    );
    return;
  }
  const exchange = beginServerExchange();
  readShownBrainServer().then(
    () => noteServerAnswered(exchange),
    (error: unknown) => {
      if (!answeredWithRefusal(error)) forgetAsk();
    },
  );
}

function answeredWithRefusal(error: unknown): boolean {
  const { source } = classifyPublicApiError(error);
  return source === 'api' || source === 'gateway' || source === 'response';
}

export function noteServerAnswered(exchange: ServerExchange): void {
  if (serverAnswered) return;
  if (exchange.offlineReportsAtStart !== offlineReports) {
    askServer();
    return;
  }
  serverAnswered = true;
  publish();
}

export function noteServerLost(): void {
  if (!serverAnswered) return;
  serverAnswered = false;
  publish();
}

export function subscribeOfflineWithoutServer(listener: () => void): () => void {
  let last = offlineWithoutServer();
  const onChange = () => {
    const next = offlineWithoutServer();
    if (next === last) return;
    last = next;
    listener();
  };
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

if (typeof window !== 'undefined') {
  window.addEventListener('offline', () => {
    offlineReports += 1;
    serverAnswered = false;
    publish();
    askServer();
  });
  window.addEventListener('online', publish);
}
