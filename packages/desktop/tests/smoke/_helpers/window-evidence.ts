import type { ElectronApplication, Page, TestInfo } from '@playwright/test';
import { mainLogEventLine, redactedText } from './main-log';

export const WINDOW_EVIDENCE_BYTES = 96 * 1024;

const MAX_ENTRIES = 4_000;
const ENDPOINT_ANSWER_WAIT_MS = 2_000;
const STATE_READ_BOUND_MS = ENDPOINT_ANSWER_WAIT_MS + 1_000;
const APP_SCHEME = 'ok-app:';
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(['127.0.0.1', 'localhost', '[::1]']);
const NETWORK_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:', 'ws:', 'wss:']);
const ROUTE_WORD = /^(?:[a-z][a-z-]{0,31}|v\d{1,2})$/;
const FAILURE_WORD = /^net::[A-Z_]{1,60}$/;
const LEVEL_WORD = /^[a-z]{1,16}$/;
const ERROR_NAME = /^[A-Z][A-Za-z]{0,39}$/;

type EntryValue = string | number | boolean;
export type WindowEvidenceEntry = Readonly<Record<string, EntryValue>>;

export function routeShape(address: string): string | null {
  const url = URL.parse(address);
  if (url === null || !NETWORK_PROTOCOLS.has(url.protocol) || !LOOPBACK_HOSTS.has(url.hostname))
    return null;
  const path = url.pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => (ROUTE_WORD.test(segment) ? segment : ':id'))
    .join('/');
  return `${url.protocol}//loopback:${url.port === '' ? 'default' : url.port}/${path}`;
}

export function shellRouteShape(address: string): string {
  if (!address.startsWith(`${APP_SCHEME}//`)) return 'other';
  const path = new URL(address).pathname
    .split('/')
    .filter((segment) => segment !== '')
    .map((segment) => (ROUTE_WORD.test(segment) ? segment : ':id'))
    .join('/');
  return `/${path}`;
}

export type UnrecordedRequestClass = 'own-scheme' | 'other-host' | 'other';

export function unrecordedRequestClass(address: string): UnrecordedRequestClass | null {
  if (routeShape(address) !== null) return null;
  if (address.startsWith(APP_SCHEME)) return 'own-scheme';
  const url = URL.parse(address);
  return url !== null && NETWORK_PROTOCOLS.has(url.protocol) ? 'other-host' : 'other';
}

export function consoleShape(text: string): Readonly<Record<string, string>> {
  const projected = mainLogEventLine(text);
  return projected === null ? { text: redactedText(text) } : { json: projected };
}

export function failureWord(errorText: string | undefined): string {
  return errorText !== undefined && FAILURE_WORD.test(errorText) ? errorText : 'other';
}

interface OpenSocket {
  readonly window: number;
  readonly route: string;
  sent: number;
  received: number;
}

type UnrecordedCounts = Record<UnrecordedRequestClass, number>;

export interface WatchedWindow {
  readonly number: number;
  readonly unrecorded: Readonly<UnrecordedCounts>;
}

export interface WindowEvidenceRecorder {
  readonly entries: WindowEvidenceEntry[];
  readonly windows: ReadonlyMap<Page, WatchedWindow>;
  readonly openSockets: ReadonlySet<OpenSocket>;
  readonly dropped: () => number;
}

export function recordWindowEvidence(
  app: Pick<ElectronApplication, 'windows' | 'on'>,
  now: () => number = Date.now,
): WindowEvidenceRecorder {
  const startedAt = now();
  const entries: WindowEvidenceEntry[] = [];
  const windows = new Map<Page, WatchedWindow>();
  const openSockets = new Set<OpenSocket>();
  let dropped = 0;
  const push = (entry: Record<string, EntryValue>) => {
    if (entries.length >= MAX_ENTRIES) {
      dropped += 1;
      return;
    }
    entries.push({ t: now() - startedAt, ...entry });
  };
  const watch = (page: Page) => {
    if (windows.has(page)) return;
    const windowNumber = windows.size;
    const counts: UnrecordedCounts = { 'own-scheme': 0, 'other-host': 0, other: 0 };
    windows.set(page, { number: windowNumber, unrecorded: counts });
    push({ window: windowNumber, kind: 'watched', route: shellRouteShape(page.url()) });
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame())
        push({ window: windowNumber, kind: 'navigated', route: shellRouteShape(frame.url()) });
    });
    page.on('load', () => {
      push({ window: windowNumber, kind: 'load', route: shellRouteShape(page.url()) });
    });
    page.on('request', (request) => {
      const address = request.url();
      const route = routeShape(address);
      if (route === null) {
        const unrecordedClass = unrecordedRequestClass(address);
        if (unrecordedClass !== null) counts[unrecordedClass] += 1;
        return;
      }
      push({
        window: windowNumber,
        kind: 'request',
        method: request.method(),
        type: request.resourceType(),
        route,
      });
    });
    page.on('response', (response) => {
      const route = routeShape(response.url());
      if (route !== null)
        push({ window: windowNumber, kind: 'response', route, status: response.status() });
    });
    page.on('requestfailed', (request) => {
      const route = routeShape(request.url());
      if (route !== null)
        push({
          window: windowNumber,
          kind: 'failed',
          route,
          failure: failureWord(request.failure()?.errorText),
        });
    });
    page.on('websocket', (socket) => {
      const route = routeShape(socket.url());
      if (route === null) return;
      const open: OpenSocket = { window: windowNumber, route, sent: 0, received: 0 };
      openSockets.add(open);
      push({ window: windowNumber, kind: 'ws-open', route });
      socket.on('framesent', () => {
        open.sent += 1;
      });
      socket.on('framereceived', () => {
        open.received += 1;
      });
      socket.on('socketerror', (text) => {
        push({ window: windowNumber, kind: 'ws-error', route, text: redactedText(text) });
      });
      socket.on('close', () => {
        openSockets.delete(open);
        push({
          window: windowNumber,
          kind: 'ws-close',
          route,
          sent: open.sent,
          received: open.received,
        });
      });
    });
    page.on('console', (message) => {
      const level = message.type();
      push({
        window: windowNumber,
        kind: 'console',
        level: LEVEL_WORD.test(level) ? level : 'other',
        ...consoleShape(message.text()),
      });
    });
    page.on('pageerror', (error) => {
      push({
        window: windowNumber,
        kind: 'page-error',
        name: ERROR_NAME.test(error.name) ? error.name : 'Error',
        text: redactedText(error.message),
      });
    });
  };
  for (const page of app.windows()) watch(page);
  app.on('window', watch);
  return { entries, windows, openSockets, dropped: () => dropped };
}

export async function boundedRead<T>(work: Promise<T>): Promise<T | 'unanswered'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'unanswered'>((settle) => {
    timer = setTimeout(() => settle('unanswered'), STATE_READ_BOUND_MS);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

export interface WindowStateRead {
  readonly windowKind: string | null;
  readonly endpoint: string | null;
  readonly endpointAfterAsk: string | null;
  readonly backgroundStatus: string | null;
}

export async function readWindowStateInPage(answerWaitMs: number): Promise<WindowStateRead> {
  const bridge = window.okDesktop;
  const windowKind = bridge?.windowKind ?? null;
  const statusRead = bridge?.cloud?.backgroundHost?.status();
  const backgroundStatusRead: Promise<string | null> =
    statusRead === undefined
      ? Promise.resolve(null)
      : Promise.race([
          statusRead.then(
            (status) => status ?? 'none',
            () => 'unreadable',
          ),
          new Promise<string>((settle) => {
            setTimeout(() => settle('unanswered'), answerWaitMs);
          }),
        ]);
  const source = bridge?.shellWindow?.localEndpoint;
  if (source === undefined)
    return {
      windowKind,
      endpoint: null,
      endpointAfterAsk: null,
      backgroundStatus: await backgroundStatusRead,
    };
  const endpoint = source.current().state;
  if (endpoint !== 'none-yet')
    return {
      windowKind,
      endpoint,
      endpointAfterAsk: endpoint,
      backgroundStatus: await backgroundStatusRead,
    };
  const endpointAfterAsk = await new Promise<string | null>((settle) => {
    let unsubscribe = () => {};
    const timer = setTimeout(() => {
      unsubscribe();
      settle(null);
    }, answerWaitMs);
    unsubscribe = source.subscribe(() => {
      clearTimeout(timer);
      unsubscribe();
      settle(source.current().state);
    });
  });
  return { windowKind, endpoint, endpointAfterAsk, backgroundStatus: await backgroundStatusRead };
}

async function windowState(page: Page, watched: WatchedWindow): Promise<WindowEvidenceEntry> {
  const unrecordedCounts = {
    unrecordedOwnScheme: watched.unrecorded['own-scheme'],
    unrecordedOtherHost: watched.unrecorded['other-host'],
    unrecordedOther: watched.unrecorded.other,
  };
  const windowNumber = watched.number;
  if (page.isClosed())
    return { window: windowNumber, kind: 'window-state', closed: true, ...unrecordedCounts };
  const read = await boundedRead(
    page
      .evaluate(readWindowStateInPage, ENDPOINT_ANSWER_WAIT_MS)
      .catch(() => 'unreadable' as const),
  );
  const route = shellRouteShape(page.url());
  if (read === 'unanswered' || read === 'unreadable')
    return { window: windowNumber, kind: 'window-state', route, read, ...unrecordedCounts };
  return {
    window: windowNumber,
    kind: 'window-state',
    route,
    windowKind: read.windowKind ?? 'none',
    endpoint: read.endpoint ?? 'none',
    endpointAfterAsk: read.endpointAfterAsk ?? 'unanswered',
    backgroundStatus: read.backgroundStatus ?? 'none',
    ...unrecordedCounts,
  };
}

export async function windowEvidenceBody(
  recorder: WindowEvidenceRecorder,
  limitBytes: number = WINDOW_EVIDENCE_BYTES,
): Promise<string> {
  const states = await Promise.all(
    [...recorder.windows].map(([page, watched]) => windowState(page, watched)),
  );
  const stillOpen = [...recorder.openSockets].map(
    (open): WindowEvidenceEntry => ({
      window: open.window,
      kind: 'ws-still-open',
      route: open.route,
      sent: open.sent,
      received: open.received,
    }),
  );
  const head = [...states, ...stillOpen].map((entry) => JSON.stringify(entry));
  const lines = recorder.entries.map((entry) => JSON.stringify(entry));
  const headBytes = Buffer.byteLength(head.map((line) => `${line}\n`).join(''));
  const kept: string[] = [];
  let used = headBytes;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const size = Buffer.byteLength(`${lines[index]}\n`);
    if (used + size > limitBytes) break;
    kept.unshift(lines[index]);
    used += size;
  }
  const scope =
    kept.length === lines.length
      ? `all ${lines.length} entries`
      : `the last ${kept.length} of ${lines.length} entries`;
  const dropped = recorder.dropped();
  const note = dropped === 0 ? '' : `; ${dropped} later entries were not recorded`;
  return [`window states, then ${scope}${note}`, ...head, ...kept].join('\n');
}

export async function attachWindowEvidence(
  testInfo: Pick<TestInfo, 'attach'>,
  recorders: readonly WindowEvidenceRecorder[],
): Promise<void> {
  for (const [slot, recorder] of recorders.entries()) {
    try {
      await testInfo.attach(`window-evidence-${slot}`, {
        body: await windowEvidenceBody(recorder),
        contentType: 'text/plain',
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      console.warn(`[smoke-test] could not attach window-evidence-${slot}: ${reason}`);
    }
  }
}
