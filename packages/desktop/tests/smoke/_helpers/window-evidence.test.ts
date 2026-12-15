import { EventEmitter } from 'node:events';
import type { LocalEndpointRead } from '@inkeep/openknowledge-core/shell-bridge';
import type { ElectronApplication } from '@playwright/test';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createLocalEndpointHolder } from '../../../src/preload/local-endpoint-source';
import {
  consoleShape,
  failureWord,
  readWindowStateInPage,
  recordWindowEvidence,
  routeShape,
  shellRouteShape,
  unrecordedRequestClass,
  windowEvidenceBody,
} from './window-evidence';

class StandInPage extends EventEmitter {
  closed = false;
  readonly frame = { url: () => this.address };

  constructor(
    private address: string,
    private readonly answer: () => Promise<unknown>,
  ) {
    super();
  }

  navigate(address: string): void {
    this.address = address;
    this.emit('framenavigated', this.frame);
  }

  mainFrame(): { url: () => string } {
    return this.frame;
  }

  isClosed(): boolean {
    return this.closed;
  }

  url(): string {
    return this.address;
  }

  evaluate(): Promise<unknown> {
    return this.answer();
  }
}

class StandInApp extends EventEmitter {
  constructor(private readonly open: StandInPage[]) {
    super();
  }

  windows(): StandInPage[] {
    return this.open;
  }
}

function asApp(app: StandInApp): Pick<ElectronApplication, 'windows' | 'on'> {
  return app as unknown as Pick<ElectronApplication, 'windows' | 'on'>;
}

function request(url: string) {
  return { url: () => url, method: () => 'GET', resourceType: () => 'fetch' };
}

const BRAIN_PAGE = 'ok-app://localhost/this-device/3f2504e0-4f89-41d3-9a0c-0305e82c3301/#/start';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('routeShape', () => {
  test('names a loopback address by port and by its route, with ids, names and the query left out', () => {
    expect(
      routeShape(
        'http://127.0.0.1:50319/v1/brains/local/documents/3f2504e0-4f89-41d3-9a0c-0305e82c3301?token=abc',
      ),
    ).toBe('http://loopback:50319/v1/brains/local/documents/:id');
    expect(routeShape('wss://localhost/collab/notes')).toBe('wss://loopback:default/collab/notes');
  });

  test('names no address that is not on this computer or not on the network', () => {
    expect(routeShape('https://example.com/v1/me')).toBeNull();
    expect(routeShape(BRAIN_PAGE)).toBeNull();
    expect(routeShape('not an address')).toBeNull();
  });
});

describe('shellRouteShape', () => {
  test('names an app page by its route with ids left out, and anything else as other', () => {
    expect(shellRouteShape(BRAIN_PAGE)).toBe('/this-device/:id');
    expect(shellRouteShape('ok-app://localhost/')).toBe('/');
    expect(shellRouteShape('about:blank')).toBe('other');
  });
});

describe('unrecordedRequestClass', () => {
  test('classes a request the recorder does not keep, and none it keeps', () => {
    expect(unrecordedRequestClass('http://127.0.0.1:4000/v1/local/account')).toBeNull();
    expect(unrecordedRequestClass('ok-app://localhost/assets/index.js')).toBe('own-scheme');
    expect(unrecordedRequestClass('https://example.com/v1/me')).toBe('other-host');
    expect(unrecordedRequestClass('data:image/png;base64,AAAA')).toBe('other');
  });
});

describe('consoleShape', () => {
  test('keeps a logged event in its projected form, and any other text redacted', () => {
    expect(
      consoleShape(JSON.stringify({ event: 'doc-notices-fetch-failed', status: 503, url: 'x' })),
    ).toEqual({ json: JSON.stringify({ event: 'doc-notices-fetch-failed', status: 503 }) });
    expect(consoleShape('could not read /Users/someone/notes/plan.md')).toEqual({
      text: 'could not read <path>',
    });
  });
});

describe('failureWord', () => {
  test('keeps a network error name and nothing else', () => {
    expect(failureWord('net::ERR_BLOCKED_BY_ORB')).toBe('net::ERR_BLOCKED_BY_ORB');
    expect(failureWord('refused for /Users/someone')).toBe('other');
    expect(failureWord(undefined)).toBe('other');
  });
});

describe('recordWindowEvidence', () => {
  test('records each window’s local requests, answers, failures, sockets, console and errors in order', () => {
    let clock = 1_000;
    const first = new StandInPage(BRAIN_PAGE, async () => null);
    const app = new StandInApp([first]);
    const recorder = recordWindowEvidence(asApp(app), () => clock);

    clock = 1_010;
    first.emit('request', request('http://127.0.0.1:4000/v1/local/account'));
    first.emit('request', request('https://example.com/v1/me'));
    first.emit('response', {
      url: () => 'http://127.0.0.1:4000/v1/local/account',
      status: () => 200,
    });
    first.emit('requestfailed', {
      url: () => 'http://127.0.0.1:4001/v1/local/brain',
      failure: () => ({ errorText: 'net::ERR_BLOCKED_BY_ORB' }),
    });
    const socket = Object.assign(new EventEmitter(), { url: () => 'ws://127.0.0.1:4001/collab' });
    first.emit('websocket', socket);
    socket.emit('framesent');
    socket.emit('framereceived');
    socket.emit('framereceived');
    socket.emit('close');
    first.emit('console', { type: () => 'warning', text: () => 'slow read of /Users/someone/x' });
    first.emit('pageerror', new TypeError('cannot read /Users/someone/y'));

    const second = new StandInPage(BRAIN_PAGE, async () => null);
    app.emit('window', second);
    clock = 1_020;
    second.emit('request', request('http://localhost:4002/v1/me/settings'));

    first.navigate('ok-app://localhost/');
    first.emit('load');

    expect(recorder.entries).toEqual([
      { t: 0, window: 0, kind: 'watched', route: '/this-device/:id' },
      {
        t: 10,
        window: 0,
        kind: 'request',
        method: 'GET',
        type: 'fetch',
        route: 'http://loopback:4000/v1/local/account',
      },
      {
        t: 10,
        window: 0,
        kind: 'response',
        route: 'http://loopback:4000/v1/local/account',
        status: 200,
      },
      {
        t: 10,
        window: 0,
        kind: 'failed',
        route: 'http://loopback:4001/v1/local/brain',
        failure: 'net::ERR_BLOCKED_BY_ORB',
      },
      { t: 10, window: 0, kind: 'ws-open', route: 'ws://loopback:4001/collab' },
      {
        t: 10,
        window: 0,
        kind: 'ws-close',
        route: 'ws://loopback:4001/collab',
        sent: 1,
        received: 2,
      },
      { t: 10, window: 0, kind: 'console', level: 'warning', text: 'slow read of <path>' },
      { t: 10, window: 0, kind: 'page-error', name: 'TypeError', text: 'cannot read <path>' },
      { t: 10, window: 1, kind: 'watched', route: '/this-device/:id' },
      {
        t: 20,
        window: 1,
        kind: 'request',
        method: 'GET',
        type: 'fetch',
        route: 'http://loopback:4002/v1/me/settings',
      },
      { t: 20, window: 0, kind: 'navigated', route: '/' },
      { t: 20, window: 0, kind: 'load', route: '/' },
    ]);
    expect(recorder.openSockets.size).toBe(0);
  });

  test('counts each window’s requests it does not keep, by class', () => {
    const page = new StandInPage(BRAIN_PAGE, async () => null);
    const recorder = recordWindowEvidence(asApp(new StandInApp([page])), () => 0);

    page.emit('request', request('ok-app://localhost/assets/index.js'));
    page.emit('request', request('ok-app://localhost/assets/index.css'));
    page.emit('request', request('https://example.com/v1/me'));
    page.emit('request', request('data:image/png;base64,AAAA'));
    page.emit('request', request('http://127.0.0.1:4000/v1/local/account'));

    expect([...recorder.windows.values()].map((watched) => watched.unrecorded)).toEqual([
      { 'own-scheme': 2, 'other-host': 1, other: 1 },
    ]);
    expect(recorder.entries.filter((entry) => entry.kind === 'request')).toHaveLength(1);
  });
});

describe('windowEvidenceBody', () => {
  test('leads with each window’s kind, route and endpoint state and any socket still open, then the latest entries that fit', async () => {
    const shown = new StandInPage(BRAIN_PAGE, async () => ({
      windowKind: 'main',
      endpoint: 'none-yet',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: 'running',
    }));
    const closed = new StandInPage(BRAIN_PAGE, async () => null);
    closed.closed = true;
    const recorder = recordWindowEvidence(asApp(new StandInApp([shown, closed])), () => 0);
    const socket = Object.assign(new EventEmitter(), { url: () => 'ws://127.0.0.1:4001/collab' });
    shown.emit('websocket', socket);
    socket.emit('framesent');
    shown.emit('request', request('ok-app://localhost/assets/index.js'));
    for (let n = 0; n < 50; n += 1)
      shown.emit('request', request(`http://127.0.0.1:4000/v1/local/brains/${n}`));

    const body = await windowEvidenceBody(recorder, 900);
    const lines = body.split('\n');

    expect(lines[0]).toMatch(/^window states, then the last \d+ of 53 entries$/);
    expect(JSON.parse(lines[1] ?? '')).toEqual({
      window: 0,
      kind: 'window-state',
      route: '/this-device/:id',
      windowKind: 'main',
      endpoint: 'none-yet',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: 'running',
      unrecordedOwnScheme: 1,
      unrecordedOtherHost: 0,
      unrecordedOther: 0,
    });
    expect(JSON.parse(lines[2] ?? '')).toEqual({
      window: 1,
      kind: 'window-state',
      closed: true,
      unrecordedOwnScheme: 0,
      unrecordedOtherHost: 0,
      unrecordedOther: 0,
    });
    expect(JSON.parse(lines[3] ?? '')).toEqual({
      window: 0,
      kind: 'ws-still-open',
      route: 'ws://loopback:4001/collab',
      sent: 1,
      received: 0,
    });
    expect(
      Buffer.byteLength(
        lines
          .slice(1)
          .map((line) => `${line}\n`)
          .join(''),
      ),
    ).toBeLessThanOrEqual(900);
    expect(lines.at(-1)).toContain('/v1/local/brains/:id');
  });

  test('says a window did not answer when its page read outlasts the bound', async () => {
    vi.useFakeTimers();
    const stuck = new StandInPage(BRAIN_PAGE, () => new Promise(() => {}));
    const recorder = recordWindowEvidence(asApp(new StandInApp([stuck])), () => 0);

    const body = windowEvidenceBody(recorder);
    await vi.advanceTimersByTimeAsync(3_000);

    expect(JSON.parse((await body).split('\n')[1] ?? '')).toEqual({
      window: 0,
      kind: 'window-state',
      route: '/this-device/:id',
      read: 'unanswered',
      unrecordedOwnScheme: 0,
      unrecordedOtherHost: 0,
      unrecordedOther: 0,
    });
  });
});

describe('readWindowStateInPage', () => {
  function showPageHolding(
    source: ReturnType<typeof createLocalEndpointHolder>['source'],
    status: () => Promise<string | null> = async () => 'running',
  ): void {
    vi.stubGlobal('window', {
      okDesktop: {
        windowKind: 'main',
        shellWindow: { localEndpoint: source },
        cloud: { backgroundHost: { status } },
      },
    });
  }

  test('asks main for a page that never asked, and reports main’s answer beside the first read', async () => {
    const mainAnswer = Promise.withResolvers<LocalEndpointRead>();
    const holder = createLocalEndpointHolder(() => mainAnswer.promise);
    showPageHolding(holder.source);

    const read = readWindowStateInPage(2_000);
    mainAnswer.resolve({ state: 'unavailable' });

    expect(await read).toEqual({
      windowKind: 'main',
      endpoint: 'none-yet',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: 'running',
    });
  });

  test('reports a value main already pushed to the page without asking again', async () => {
    const read = vi.fn(async (): Promise<LocalEndpointRead> => ({ state: 'none-yet' }));
    const holder = createLocalEndpointHolder(read);
    holder.receive({ state: 'unavailable' });
    showPageHolding(holder.source);

    expect(await readWindowStateInPage(2_000)).toEqual({
      windowKind: 'main',
      endpoint: 'unavailable',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: 'running',
    });
    expect(read).not.toHaveBeenCalled();
  });

  test('says main gave no new value when the page already asked and nothing changed within the wait', async () => {
    vi.useFakeTimers();
    const holder = createLocalEndpointHolder(async () => ({ state: 'none-yet' }));
    holder.source.current();
    await vi.advanceTimersByTimeAsync(0);
    showPageHolding(holder.source);

    const read = readWindowStateInPage(2_000);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await read).toEqual({
      windowKind: 'main',
      endpoint: 'none-yet',
      endpointAfterAsk: null,
      backgroundStatus: 'running',
    });
  });

  test('reports the background status as unanswered when main does not answer within the wait', async () => {
    vi.useFakeTimers();
    const holder = createLocalEndpointHolder(async () => ({ state: 'none-yet' }));
    holder.receive({ state: 'unavailable' });
    showPageHolding(holder.source, () => new Promise(() => {}));

    const read = readWindowStateInPage(2_000);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await read).toEqual({
      windowKind: 'main',
      endpoint: 'unavailable',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: 'unanswered',
    });
  });

  test('reports no background status on a page whose bridge has none', async () => {
    const holder = createLocalEndpointHolder(async () => ({ state: 'none-yet' }));
    holder.receive({ state: 'unavailable' });
    vi.stubGlobal('window', {
      okDesktop: { windowKind: 'main', shellWindow: { localEndpoint: holder.source } },
    });

    expect(await readWindowStateInPage(2_000)).toEqual({
      windowKind: 'main',
      endpoint: 'unavailable',
      endpointAfterAsk: 'unavailable',
      backgroundStatus: null,
    });
  });
});
