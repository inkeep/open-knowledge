import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicApiRefusalResponse } from '@inkeep/openknowledge-server/public-api-handler';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi,
} from 'vitest';
import WebSocket from 'ws';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import { CustodyStore } from './custody-store.ts';
import type { DaemonEvent } from './events.ts';
import { isBrainListing, type ListingPage } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';
import { SyncCoordinator, type SyncCoordinatorConfig } from './sync-coordinator.ts';
import type { DaemonTransport } from './transport.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface ListingRequest {
  readonly conditional: boolean;
  readonly recursive: boolean;
  readonly answer: 'listed' | 'unchanged';
}

function listingTransport(options: { readonly tagged: boolean }): {
  readonly transport: DaemonTransport;
  readonly listings: ListingRequest[];
} {
  const listings: ListingRequest[] = [];
  const transport: DaemonTransport = {
    async fetch(input, init) {
      if (!isBrainListing(input)) return globalThis.fetch(input, init);
      const url = new URL(input);
      const ifNoneMatch = new Headers(init?.headers).get('if-none-match');
      const asked = {
        conditional: ifNoneMatch !== null,
        recursive: url.searchParams.get('recursive') === 'true',
      };
      const upstream = await globalThis.fetch(input, init);
      if (!options.tagged || !upstream.ok || url.searchParams.has('cursor')) {
        listings.push({ ...asked, answer: 'listed' });
        return upstream;
      }
      const page = (await upstream.json()) as ListingPage;
      const etag = `"${createHash('sha256').update(JSON.stringify(page.items)).digest('hex')}"`;
      if (ifNoneMatch === etag) {
        listings.push({ ...asked, answer: 'unchanged' });
        return new Response(null, { status: 304, headers: { etag } });
      }
      listings.push({ ...asked, answer: 'listed' });
      return Response.json(page, { headers: { etag } });
    },
  };
  return { transport, listings };
}

function listingChanged(): Response {
  return publicApiRefusalResponse('LISTING_CHANGED', { defined: true });
}

function advertisingLiveness(
  transport: DaemonTransport,
  advertised: { readonly collabLiveness?: 'ping' },
): DaemonTransport {
  return {
    ...transport,
    fetch: (input, init) =>
      new URL(input).pathname === '/api/config'
        ? Promise.resolve(Response.json(advertised))
        : transport.fetch(input, init),
  };
}

describe('change-driven reconcile against the real server', () => {
  let folder: string;
  let stateDir: string;
  let events: DaemonEvent[];
  const coordinators: SyncCoordinator[] = [];
  const silent = createDaemonLogger('change-driven', { level: 'silent' });

  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-change-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-change-state-'));
    events = [];
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  async function startCoordinator(
    prefix: string,
    overrides: Partial<SyncCoordinatorConfig>,
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      holdbackMs: 25,
      syncTimeoutMs: 15_000,
      logger: silent,
      docFilter: (name) => name.startsWith(prefix),
      onEvent: (event) => events.push(event),
      ...overrides,
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  function fileText(relPath: string): string | null {
    try {
      return readFileSync(join(folder, relPath), 'utf-8');
    } catch {
      return null;
    }
  }

  test.each(['custody-error', 'new-hold'] as const)(
    'deferred activation retries after %s and opens the cloud change feed',
    async (failure) => {
      const prefix = `activation-${crypto.randomUUID()}`;
      const workspaceId = `ws-${prefix}`;
      const store = CustodyStore.open(join(stateDir, 'custody.db'));
      try {
        const gate = BindingSafetyGate.load({
          store: store.safetyFor(workspaceId),
          folder,
          identity: { serverUrl: server.baseUrl, workspaceId, principalId: null },
          logger: silent,
        });
        gate.finishChecking();
        gate.raise('branch-mismatch');
        gate.dispose();
      } finally {
        store.close();
      }
      let coordinator: SyncCoordinator | undefined;
      const recover = vi.spyOn(StagingCopies.prototype, 'recoverLeftBehind');
      recover.mockImplementationOnce(async () => {
        if (failure === 'custody-error') throw new Error('staging custody is temporarily busy');
        if (coordinator === undefined) throw new Error('the held coordinator was not started');
        coordinator.safety.raise('branch-mismatch');
        coordinator.safety.require('staging-cleanup');
      });
      onTestFinished(() => recover.mockRestore());
      coordinator = await startCoordinator(prefix, { reconcileIntervalMs: 60_000 });
      expect(recover).not.toHaveBeenCalled();
      coordinator.safety.clear('branch-mismatch');
      await coordinator.releaseSettled;
      expect(recover).toHaveBeenCalledOnce();
      coordinator.safety.raise('branch-mismatch');
      coordinator.safety.clear('branch-mismatch');
      await coordinator.releaseSettled;
      expect(recover).toHaveBeenCalledTimes(2);
      const name = `${prefix}-fresh.md`;
      const created = await fetch(`${server.baseUrl}/api/create-page`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
        body: JSON.stringify({ path: name }),
      });
      expect(created.ok, await created.text()).toBe(true);
      await pollUntil(() => fileText(name) !== null, 15_000);
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );

  test('a cloud create reaches the folder from the change signal, long before the safety poll', async () => {
    const prefix = `signal-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    await startCoordinator(prefix, { reconcileIntervalMs: 60_000, transport });
    await pollUntil(() => events.some((event) => event.kind === 'server-index'), 15_000);
    const before = listings.length;

    const created = await fetch(`${server.baseUrl}/api/create-page`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ path: `${prefix}-fresh.md` }),
    });
    expect(created.ok, await created.text()).toBe(true);

    await pollUntil(() => fileText(`${prefix}-fresh.md`) !== null, 15_000);
    expect(listings.length).toBeGreaterThan(before);
  }, 60_000);

  test('an idle binding does not poll the cloud listing between safety polls', async () => {
    const prefix = `idle-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    await startCoordinator(prefix, { reconcileIntervalMs: 60_000, transport });
    await pollUntil(() => events.some((event) => event.kind === 'server-index'), 15_000);
    await wait(3_000);
    const settled = listings.length;
    await wait(5_000);
    expect(listings.slice(settled)).toEqual([]);
  }, 60_000);

  function cadenceLogger(name: string): {
    readonly logger: ReturnType<typeof createDaemonLogger>;
    readonly cadences: number[];
    readonly feedLive: () => boolean;
  } {
    const cadences: number[] = [];
    let live = false;
    const logger = createDaemonLogger(name, {
      level: 'debug',
      destination: {
        write: (record) => {
          const parsed = JSON.parse(record) as { msg?: string; baseMs?: number; live?: boolean };
          if (parsed.msg === 'the safety reconcile cadence changed')
            cadences.push(parsed.baseMs ?? -1);
          if (parsed.msg === 'the cloud change feed went live or dropped')
            live = parsed.live === true;
        },
      },
    });
    return { logger, cadences, feedLive: () => live };
  }

  function refusableSockets(): {
    readonly WebSocketPolyfill: typeof WebSocket;
    readonly sockets: WebSocket[];
    refuse(): void;
  } {
    const sockets: WebSocket[] = [];
    let refusing = false;
    class RefusableSocket extends WebSocket {
      constructor(url: string) {
        super(refusing ? 'ws://127.0.0.1:9' : url);
        sockets.push(this);
      }
    }
    return {
      WebSocketPolyfill: RefusableSocket,
      sockets,
      refuse: () => {
        refusing = true;
      },
    };
  }

  test('a live change feed under ping liveness is not re-listed between stretched safety polls', async () => {
    const prefix = `stretched-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    const { logger, cadences } = cadenceLogger('stretched');
    await startCoordinator(prefix, {
      reconcileIntervalMs: 300,
      liveReconcileIntervalMs: 60_000,
      logger,
      transport: advertisingLiveness(transport, { collabLiveness: 'ping' }),
    });
    await pollUntil(() => cadences.includes(60_000), 15_000);
    const settled = listings.length;
    await wait(3_000);
    expect(listings.slice(settled)).toEqual([]);
  }, 60_000);

  test('a live change feed without ping liveness keeps the base safety poll', async () => {
    const prefix = `unstretched-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    const { logger, cadences, feedLive } = cadenceLogger('unstretched');
    await startCoordinator(prefix, {
      reconcileIntervalMs: 300,
      liveReconcileIntervalMs: 60_000,
      logger,
      transport: advertisingLiveness(transport, {}),
    });
    await pollUntil(() => feedLive() && cadences.includes(300), 15_000);
    const settled = listings.length;
    await wait(3_000);
    expect(feedLive()).toBe(true);
    expect(listings.length - settled).toBeGreaterThanOrEqual(5);
    expect(cadences).not.toContain(60_000);
  }, 60_000);

  test('a dropped change feed brings the safety poll back within the base interval', async () => {
    const prefix = `dropped-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    const { logger, cadences } = cadenceLogger('dropped');
    const { WebSocketPolyfill, sockets, refuse } = refusableSockets();
    await startCoordinator(prefix, {
      reconcileIntervalMs: 300,
      liveReconcileIntervalMs: 60_000,
      logger,
      transport: {
        ...advertisingLiveness(transport, { collabLiveness: 'ping' }),
        WebSocketPolyfill,
      },
    });
    await pollUntil(() => cadences.includes(60_000), 15_000);
    const settled = listings.length;
    await wait(1_000);
    expect(listings.length).toBe(settled);

    refuse();
    const droppedAt = Date.now();
    for (const socket of sockets) socket.terminate();
    await pollUntil(() => listings.length > settled, 5_000, 10);
    expect(Date.now() - droppedAt).toBeLessThan(1_500);
    await pollUntil(() => listings.length >= settled + 4, 5_000, 20);
  }, 60_000);

  test('a change feed that drops while a signalled reconcile is pending does not postpone it', async () => {
    const prefix = `pending-${crypto.randomUUID()}`;
    const { transport, listings } = listingTransport({ tagged: false });
    const { logger, cadences } = cadenceLogger('pending');
    const { WebSocketPolyfill, sockets, refuse } = refusableSockets();
    await startCoordinator(prefix, {
      reconcileIntervalMs: 20_000,
      liveReconcileIntervalMs: 60_000,
      logger,
      transport: {
        ...advertisingLiveness(transport, { collabLiveness: 'ping' }),
        WebSocketPolyfill,
      },
    });
    await pollUntil(() => cadences.includes(60_000), 15_000);
    const settled = listings.length;
    const [feedSocket] = sockets;
    if (feedSocket === undefined || sockets.length !== 1)
      throw new Error('Expected one feed socket');
    let droppedAt: number | null = null;
    feedSocket.on('message', (data: Buffer | ArrayBuffer | Buffer[]) => {
      if (droppedAt !== null) return;
      const bytes = Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data instanceof ArrayBuffer ? new Uint8Array(data) : data);
      if (!bytes.includes('"ch":"files"')) return;
      droppedAt = Date.now();
      refuse();
      setTimeout(() => feedSocket.terminate(), 0);
    });

    const created = await fetch(`${server.baseUrl}/api/create-page`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ path: `${prefix}-fresh.md` }),
    });
    expect(created.ok, await created.text()).toBe(true);
    await pollUntil(() => droppedAt !== null, 10_000, 10);
    await pollUntil(() => listings.length > settled, 8_000, 10);
    expect(Date.now() - (droppedAt ?? 0)).toBeLessThan(8_000);
    await pollUntil(() => fileText(`${prefix}-fresh.md`) !== null, 8_000);
  }, 60_000);

  function watchFile(relPath: string): { readonly lost: () => boolean; readonly stop: () => void } {
    let lost = false;
    const timer = setInterval(() => {
      if (fileText(relPath) === null) lost = true;
    }, 5);
    return { lost: () => lost, stop: () => clearInterval(timer) };
  }

  test('an unchanged listing answers 304 to its ETag and the remembered listing is reused, and a changed one lists again', async () => {
    const prefix = `tagged-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-seed.md`), '# Seed\n', 'utf-8');
    await awaitFileWatcherIndexed(server, `${prefix}-seed.md`);
    const { transport, listings } = listingTransport({ tagged: true });
    await startCoordinator(prefix, { reconcileIntervalMs: 200, changeDriven: false, transport });
    await pollUntil(() => fileText(`${prefix}-seed.md`) === '# Seed\n', 15_000);
    const seed = watchFile(`${prefix}-seed.md`);
    onTestFinished(seed.stop);
    await pollUntil(
      () => listings.filter((request) => request.answer === 'unchanged').length >= 3,
      45_000,
    );
    const idle = listings.slice(listings.findIndex((request) => request.answer === 'unchanged'));
    expect(listings[0]).toEqual({ conditional: false, recursive: true, answer: 'listed' });
    expect(idle.every((request) => request.conditional)).toBe(true);
    expect(idle.filter((request) => request.answer === 'listed')).toEqual([]);
    expect(listings.every((request) => request.recursive)).toBe(true);
    expect(seed.lost()).toBe(false);

    const before = listings.length;
    writeFileSync(join(server.contentDir, `${prefix}-later.md`), '# Later\n', 'utf-8');
    await pollUntil(() => fileText(`${prefix}-later.md`) === '# Later\n', 15_000);
    expect(listings.slice(before)).toContainEqual({
      conditional: true,
      recursive: true,
      answer: 'listed',
    });
    expect(seed.lost()).toBe(false);
    expect(fileText(`${prefix}-seed.md`)).toBe('# Seed\n');
  }, 90_000);

  test('a listing read in more than one page is remembered only once every page was read', async () => {
    const prefix = `paged-tag-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    await Promise.all([
      awaitFileWatcherIndexed(server, `${prefix}-a.md`),
      awaitFileWatcherIndexed(server, `${prefix}-b.md`),
    ]);
    const etag = `"${prefix}"`;
    let refusing = true;
    let refusals = 0;
    const firstPages: Array<{ readonly ifNoneMatch: string | null; readonly refusing: boolean }> =
      [];
    const transport: DaemonTransport = {
      async fetch(input, init) {
        if (!isBrainListing(input)) return globalThis.fetch(input, init);
        const url = new URL(input);
        url.searchParams.set('limit', '1');
        const headers = new Headers(init?.headers);
        if (!url.searchParams.has('cursor')) {
          const ifNoneMatch = headers.get('if-none-match');
          firstPages.push({ ifNoneMatch, refusing });
          if (ifNoneMatch === etag) return new Response(null, { status: 304, headers: { etag } });
          headers.delete('if-none-match');
          const upstream = await globalThis.fetch(url.toString(), { ...init, headers });
          return Response.json(await upstream.json(), { headers: { etag } });
        }
        if (refusing) {
          refusals += 1;
          return listingChanged();
        }
        return globalThis.fetch(url.toString(), init);
      },
    };
    await startCoordinator(prefix, { reconcileIntervalMs: 200, changeDriven: false, transport });
    const refusingFirstPages = () => firstPages.filter((page) => page.refusing);
    await pollUntil(
      () => refusals >= 6 || refusingFirstPages().some((page) => page.ifNoneMatch !== null),
      30_000,
    );
    expect(refusingFirstPages().map((page) => page.ifNoneMatch)).toEqual(
      refusingFirstPages().map(() => null),
    );
    expect(fileText(`${prefix}-a.md`)).toBeNull();
    expect(fileText(`${prefix}-b.md`)).toBeNull();
    refusing = false;
    await pollUntil(
      () => fileText(`${prefix}-a.md`) === '# A\n' && fileText(`${prefix}-b.md`) === '# B\n',
      30_000,
    );
    await pollUntil(() => firstPages.some((page) => page.ifNoneMatch === etag), 15_000);

    expect(refusingFirstPages().length).toBeGreaterThanOrEqual(2);
    expect(fileText(`${prefix}-a.md`)).toBe('# A\n');
    expect(fileText(`${prefix}-b.md`)).toBe('# B\n');
  }, 90_000);

  test('a listing that changes between its pages is read again from its first page, and no entry the cloud holds is deleted', async () => {
    const prefix = `drift-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    await Promise.all([
      awaitFileWatcherIndexed(server, `${prefix}-a.md`),
      awaitFileWatcherIndexed(server, `${prefix}-b.md`),
    ]);
    const pages: Array<'first' | 'next' | 'refused'> = [];
    let armed = false;
    const transport: DaemonTransport = {
      async fetch(input, init) {
        if (!isBrainListing(input)) return globalThis.fetch(input, init);
        const url = new URL(input);
        const cursor = url.searchParams.get('cursor');
        if (!armed) return globalThis.fetch(input, init);
        url.searchParams.set('limit', '1');
        if (cursor !== null && !pages.includes('refused')) {
          pages.push('refused');
          writeFileSync(join(server.contentDir, `${prefix}-c.md`), '# C\n', 'utf-8');
          return listingChanged();
        }
        pages.push(cursor === null ? 'first' : 'next');
        return globalThis.fetch(url.toString(), init);
      },
    };
    await startCoordinator(prefix, { reconcileIntervalMs: 200, changeDriven: false, transport });
    await pollUntil(
      () => fileText(`${prefix}-a.md`) === '# A\n' && fileText(`${prefix}-b.md`) === '# B\n',
      15_000,
    );
    const watched = [watchFile(`${prefix}-a.md`), watchFile(`${prefix}-b.md`)];
    onTestFinished(() => {
      for (const watch of watched) watch.stop();
    });
    armed = true;
    await pollUntil(() => fileText(`${prefix}-c.md`) === '# C\n', 15_000);

    expect(pages.slice(0, 3)).toEqual(['first', 'refused', 'first']);
    expect(pages.slice(2)).toContain('next');
    expect(watched.map((watch) => watch.lost())).toEqual([false, false]);
    expect(fileText(`${prefix}-a.md`)).toBe('# A\n');
    expect(fileText(`${prefix}-b.md`)).toBe('# B\n');
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: 'reachability', reachable: false }),
    );
  }, 60_000);

  function refusingTransport(
    refuse: (refusals: number) => boolean,
    answer: () => Response = listingChanged,
  ): {
    readonly transport: DaemonTransport;
    readonly pages: Array<'first' | 'next' | 'refused'>;
  } {
    const pages: Array<'first' | 'next' | 'refused'> = [];
    const transport: DaemonTransport = {
      async fetch(input, init) {
        if (!isBrainListing(input)) return globalThis.fetch(input, init);
        const url = new URL(input);
        url.searchParams.set('limit', '1');
        const cursor = url.searchParams.get('cursor');
        if (cursor !== null && refuse(pages.filter((page) => page === 'refused').length)) {
          pages.push('refused');
          return answer();
        }
        pages.push(cursor === null ? 'first' : 'next');
        return globalThis.fetch(url.toString(), init);
      },
    };
    return { transport, pages };
  }

  test('a later page the cloud no longer holds is read again from the first page', async () => {
    const prefix = `refused-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    const { transport, pages } = refusingTransport((refusals) => refusals === 0);
    const warnings: Array<{ readonly msg?: string }> = [];
    await startCoordinator(prefix, {
      reconcileIntervalMs: 60_000,
      transport,
      logger: createDaemonLogger('refused-page', {
        level: 'warn',
        destination: { write: (record) => warnings.push(JSON.parse(record)) },
      }),
    });
    await pollUntil(() => events.some((event) => event.kind === 'server-index'), 15_000);
    expect(pages.slice(0, 3)).toEqual(['first', 'refused', 'first']);
    expect(warnings.map((record) => record.msg)).not.toContain(
      'could not list the cloud documents',
    );
  }, 60_000);

  test('a cursor the cloud says was sent with other filters fails the read instead of restarting it', async () => {
    const prefix = `mismatched-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    const { transport, pages } = refusingTransport(
      () => true,
      () => publicApiRefusalResponse('CURSOR_MISMATCH', { defined: true }),
    );
    const warnings: Array<{ readonly msg?: string }> = [];
    await startCoordinator(prefix, {
      reconcileIntervalMs: 60_000,
      changeDriven: false,
      transport,
      logger: createDaemonLogger('mismatched-cursor', {
        level: 'warn',
        destination: { write: (record) => warnings.push(JSON.parse(record)) },
      }),
    });
    await pollUntil(
      () => warnings.some((record) => record.msg === 'could not list the cloud documents'),
      15_000,
    );
    expect(pages.slice(0, 2)).toEqual(['first', 'refused']);
    expect(warnings.map((record) => record.msg)).not.toContain(
      'skipped a reconcile pass over a moving cloud listing',
    );
    expect(fileText(`${prefix}-a.md`)).toBeNull();
  }, 60_000);

  test('a pass skipped over a listing that keeps changing deletes nothing, still runs maintenance and never calls the cloud unreachable', async () => {
    const prefix = `always-refused-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    let armed = false;
    const { transport, pages } = refusingTransport(() => armed);
    const sites: string[] = [];
    const records: Array<{ readonly msg?: string }> = [];
    const refusalsAtSkip: number[] = [];
    await startCoordinator(prefix, {
      reconcileIntervalMs: 200,
      inventoryIntervalMs: 0,
      changeDriven: false,
      transport,
      failureInjector: (site) => {
        sites.push(site);
        return null;
      },
      logger: createDaemonLogger('always-refused', {
        level: 'info',
        destination: {
          write: (record) => {
            const parsed = JSON.parse(record) as { msg?: string };
            records.push(parsed);
            if (parsed.msg === 'skipped a reconcile pass over a moving cloud listing')
              refusalsAtSkip.push(pages.filter((page) => page === 'refused').length);
          },
        },
      }),
    });
    await pollUntil(
      () => fileText(`${prefix}-a.md`) === '# A\n' && fileText(`${prefix}-b.md`) === '# B\n',
      15_000,
    );
    const watched = [watchFile(`${prefix}-a.md`), watchFile(`${prefix}-b.md`)];
    onTestFinished(() => {
      for (const watch of watched) watch.stop();
    });
    const armedAt = pages.length;
    const inventoriesBefore = sites.filter((site) => site === 'inventory').length;
    armed = true;
    await pollUntil(
      () =>
        refusalsAtSkip.length >= 2 &&
        sites.filter((site) => site === 'inventory').length >= inventoriesBefore + 2,
      30_000,
    );

    expect(refusalsAtSkip.slice(0, 2)).toEqual([3, 6]);
    expect(pages.slice(armedAt)).not.toContain('next');
    expect(watched.map((watch) => watch.lost())).toEqual([false, false]);
    expect(fileText(`${prefix}-a.md`)).toBe('# A\n');
    expect(fileText(`${prefix}-b.md`)).toBe('# B\n');
    expect(events).not.toContainEqual(
      expect.objectContaining({ kind: 'reachability', reachable: false }),
    );
    expect(records.map((record) => record.msg)).not.toContain('could not list the cloud documents');
  }, 60_000);

  test('skipped passes warn from the third in a row, and a completed listing starts the count again', async () => {
    const prefix = `skip-count-${crypto.randomUUID()}`;
    writeFileSync(join(server.contentDir, `${prefix}-a.md`), '# A\n', 'utf-8');
    writeFileSync(join(server.contentDir, `${prefix}-b.md`), '# B\n', 'utf-8');
    let phase: 'skipping' | 'completing' | 'skipping-again' | 'settled' = 'skipping';
    let refusals = 0;
    let served = 0;
    const transport: DaemonTransport = {
      async fetch(input, init) {
        if (!isBrainListing(input)) return globalThis.fetch(input, init);
        const url = new URL(input);
        url.searchParams.set('limit', '1');
        const cursor = url.searchParams.get('cursor');
        if (cursor === null && phase === 'completing' && served > 0) phase = 'skipping-again';
        const refuse = cursor !== null && (phase === 'skipping' || phase === 'skipping-again');
        if (refuse) {
          refusals += 1;
          if (refusals === 9) phase = 'completing';
          if (refusals === 15) phase = 'settled';
          return listingChanged();
        }
        if (cursor !== null && phase === 'completing') served += 1;
        return globalThis.fetch(url.toString(), init);
      },
    };
    const skips: number[] = [];
    await startCoordinator(prefix, {
      reconcileIntervalMs: 200,
      changeDriven: false,
      transport,
      logger: createDaemonLogger('skip-count', {
        level: 'warn',
        destination: {
          write: (record) => {
            const parsed = JSON.parse(record) as { msg?: string; consecutiveSkips?: number };
            if (parsed.msg === 'skipped a reconcile pass over a moving cloud listing')
              skips.push(parsed.consecutiveSkips ?? -1);
          },
        },
      }),
    });
    await pollUntil(() => phase === 'settled', 45_000);
    await pollUntil(() => fileText(`${prefix}-b.md`) === '# B\n', 15_000);
    expect(skips).toEqual([3]);
  }, 90_000);
});
