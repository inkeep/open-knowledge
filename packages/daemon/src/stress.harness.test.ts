import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { context, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore, type DocKey } from './custody-store.ts';
import { isErrno } from './errno.ts';
import { cloudDocumentsMatch, cloudDocumentText } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';
import type { DaemonTransport } from './transport.ts';

const exporter = new InMemorySpanExporter();
let server: TestServer;

beforeAll(async () => {
  const provider = new BasicTracerProvider({
    spanProcessors: [new SimpleSpanProcessor(exporter)],
  });
  trace.setGlobalTracerProvider(provider);
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  context.setGlobalContextManager(new AsyncLocalStorageContextManager());

  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await restoreTestTelemetryAfter(
    () => server.cleanup(),
    () => {
      trace.disable();
      propagation.disable();
      context.disable();
    },
  );
});

describe('daemon stress scenarios', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];
  const clients: TestClient[] = [];

  beforeEach(() => {
    exporter.reset();
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-stress-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-stress-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    for (const client of clients.splice(0)) await client.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('stress-e2e', { level: 'silent' });

  async function startCoordinator(
    docPrefix: string,
    holdbackMs = 50,
    transport?: DaemonTransport,
    reconcileIntervalMs?: number,
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      ...(reconcileIntervalMs !== undefined && { reconcileIntervalMs }),
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${docPrefix}`,
      stateDir,
      holdbackMs,
      syncTimeoutMs: 15_000,
      ...(transport && { transport }),
      logger: silent,
      docFilter: (name) => name.startsWith(docPrefix),
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  async function serverText(docName: string): Promise<string | null> {
    return cloudDocumentText(server.baseUrl, docName);
  }

  function fileText(relPath: string): string | null {
    const abs = join(folder, relPath);
    try {
      return readFileSync(abs, 'utf-8');
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return null;
      throw error;
    }
  }

  function opSpans(kind: string, docNames: ReadonlySet<string>): ReadableSpan[] {
    return exporter
      .getFinishedSpans()
      .filter(
        (s) =>
          s.name === 'daemon.op' &&
          s.attributes['op.kind'] === kind &&
          docNames.has(String(s.attributes['doc.name'])),
      );
  }

  function trashedFiles(): string[] {
    const trashDir = join(stateDir, 'trash');
    if (!existsSync(trashDir)) return [];
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, entry.name);
        if (entry.isDirectory()) walk(p);
        else files.push(entry.name);
      }
    };
    walk(trashDir);
    return files;
  }

  function withCustody<T>(fn: (custody: CustodyStore) => T): T {
    const custody = CustodyStore.open(join(stateDir, 'custody.db'));
    try {
      return fn(custody);
    } finally {
      custody.close();
    }
  }

  test('a 100-file create burst mints every doc byte-identically', async () => {
    const prefix = `burst-${crypto.randomUUID().slice(0, 8)}`;
    const coordinator = await startCoordinator(prefix);

    const docs = new Map<string, string>();
    for (let i = 0; i < 100; i++) {
      const name = `${prefix}-${String(i).padStart(3, '0')}`;
      const body = `# Burst ${i}\n\nbody of ${name}\n`;
      docs.set(name, body);
      writeFileSync(join(folder, `${name}.md`), body, 'utf-8');
    }

    await pollUntil(() => cloudDocumentsMatch(server.baseUrl, docs), 60_000);
    await coordinator.stop();

    const creates = opSpans('create', new Set(docs.keys()));
    const covered = new Set(creates.map((s) => String(s.attributes['doc.name'])));
    const uncovered = JSON.stringify(
      [...docs.keys()]
        .filter((name) => !covered.has(name))
        .map((name) => [
          name,
          exporter
            .getFinishedSpans()
            .filter((s) => s.name === 'daemon.op' && String(s.attributes['doc.name']) === name)
            .map((s) => String(s.attributes['op.kind'])),
        ]),
    );
    expect(covered.size, uncovered).toBe(100);
    for (const span of creates) {
      expect(['no-collision', 'adopted', 'already-mapped']).toContain(
        span.attributes['create.resolution'],
      );
    }
    const notices = withCustody((c) => c.readNotices(`ws-${prefix}`));
    expect(notices).toHaveLength(0);
  }, 120_000);

  test('an edit storm faster than the holdback coalesces and converges', async () => {
    const prefix = `storm-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    await startCoordinator(prefix);

    let body = '# Storm\n';
    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await pollUntil(async () => (await serverText(doc)) === body, 20_000);
    exporter.reset();

    for (let i = 0; i < 60; i++) {
      body += `line-${i}\n`;
      writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
      await sleep(10);
    }
    await pollUntil(async () => (await serverText(doc)) === body, 30_000);
    expect(fileText(`${doc}.md`)).toBe(body);

    const batches = exporter.getFinishedSpans().filter((s) => s.name === 'daemon.watch.batch');
    expect(batches.length).toBeLessThan(30);

    const key: DocKey = { workspaceId: `ws-${prefix}`, docId: doc };
    expect(withCustody((c) => c.readConflicts(key))).toHaveLength(0);
  }, 120_000);

  test.each([1, 2])(
    'a mass delete burst from the cloud lands in the trash, and a local one is held for review with no cloud delete (run %i)',
    async () => {
      const prefix = `massdel-${crypto.randomUUID().slice(0, 8)}`;
      let deleteRequests = 0;
      const coordinator = await startCoordinator(
        prefix,
        50,
        {
          fetch: async (input, init) => {
            const response = await fetch(input, init);
            if (new URL(input).pathname === '/api/delete-path') {
              deleteRequests += 1;
            }
            return response;
          },
        },
        2_000,
      );

      const localNames: string[] = [];
      const serverNames: string[] = [];
      const body = (name: string): string => `# ${name}\n\nkeep me recoverable\n`;
      for (let i = 0; i < 30; i++) {
        const ln = `${prefix}-local-${String(i).padStart(2, '0')}`;
        const sn = `${prefix}-remote-${String(i).padStart(2, '0')}`;
        localNames.push(ln);
        serverNames.push(sn);
        writeFileSync(join(folder, `${ln}.md`), body(ln), 'utf-8');
        writeFileSync(join(folder, `${sn}.md`), body(sn), 'utf-8');
      }
      await pollUntil(
        () =>
          cloudDocumentsMatch(
            server.baseUrl,
            [...localNames, ...serverNames].map((n) => [n, body(n)] as const),
          ),
        60_000,
      );

      for (const name of serverNames) {
        const response = await fetch(`${server.baseUrl}/api/delete-path`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
          body: JSON.stringify({ kind: 'file', path: `${name}.md` }),
        });
        expect(response.ok).toBe(true);
        await response.body?.cancel();
      }
      await pollUntil(() => {
        const t = trashedFiles();
        return serverNames.every(
          (n) => !existsSync(join(folder, `${n}.md`)) && t.includes(`${n}.md`),
        );
      }, 110_000);

      const lateNames = Array.from(
        { length: 20 },
        (_, i) => `${prefix}-local-${String(30 + i).padStart(2, '0')}`,
      );
      for (const name of lateNames) writeFileSync(join(folder, `${name}.md`), body(name), 'utf-8');
      await pollUntil(
        () =>
          cloudDocumentsMatch(
            server.baseUrl,
            lateNames.map((n) => [n, body(n)] as const),
          ),
        60_000,
      );
      localNames.push(...lateNames);
      for (const name of localNames) unlinkSync(join(folder, `${name}.md`));
      await pollUntil(
        () => coordinator.safetyStatus().holds.some((hold) => hold.kind === 'bulk-review-required'),
        60_000,
      );
      const status = coordinator.safetyStatus();
      const review = await coordinator.reviewStatus({
        bindingId: status.bindingId ?? '',
        generation: status.generation,
      });
      if (!review.ok) throw new Error(review.message);

      expect(review.review?.counts).toMatchObject({ deleted: 50, affected: 50 });
      expect(deleteRequests).toBe(0);
      expect(localNames.every((n) => existsSync(join(server.contentDir, `${n}.md`)))).toBe(true);
      withCustody((c) => {
        for (const name of localNames) {
          expect(c.findTombstoneByHash(`ws-${prefix}`, contentHash(body(name)))).toBeNull();
        }
      });
    },
    300_000,
  );

  test('a 50-file rename storm preserves identity with no fresh-create residue', async () => {
    const prefix = `rename-${crypto.randomUUID().slice(0, 8)}`;
    const coordinator = await startCoordinator(prefix, 150);

    const bodies = new Map<string, string>();
    for (let i = 0; i < 50; i++) {
      const name = `${prefix}-orig-${String(i).padStart(2, '0')}`;
      const body = `# Doc ${i}\n\nrename me but keep my identity\n`;
      bodies.set(name, body);
      writeFileSync(join(folder, `${name}.md`), body, 'utf-8');
    }
    await pollUntil(() => cloudDocumentsMatch(server.baseUrl, bodies), 60_000);
    exporter.reset();

    const renamed = new Map<string, string>();
    for (const [name, body] of bodies) {
      const to = name.replace('-orig-', '-moved-');
      renamed.set(to, body);
      renameSync(join(folder, `${name}.md`), join(folder, `${to}.md`));
    }

    await pollUntil(
      async () =>
        (await cloudDocumentsMatch(server.baseUrl, renamed)) &&
        [...bodies.keys()].every((n) => !existsSync(join(server.contentDir, `${n}.md`))),
      150_000,
    );
    await coordinator.stop();

    const kindsByDoc = new Map<string, string[]>();
    for (const s of exporter.getFinishedSpans()) {
      if (s.name !== 'daemon.op') continue;
      const doc = String(s.attributes['doc.name']);
      if (!renamed.has(doc) && !bodies.has(doc)) continue;
      kindsByDoc.set(doc, [...(kindsByDoc.get(doc) ?? []), String(s.attributes['op.kind'])]);
    }
    const distribution = JSON.stringify([...kindsByDoc.entries()].sort());
    const freshCreates = opSpans('create', new Set(renamed.keys()));
    expect(freshCreates, distribution).toHaveLength(0);
    const uncovered = [...renamed.keys()].filter(
      (n) => !(kindsByDoc.get(n) ?? []).some((k) => k === 'rename'),
    );
    expect(uncovered, distribution).toEqual([]);
  }, 240_000);

  test('both-sides concurrent edits converge with both lines retained, round after round', async () => {
    const prefix = `contend-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    await startCoordinator(prefix);

    let converged = '# Contention\n\nseed\n';
    writeFileSync(join(folder, `${doc}.md`), converged, 'utf-8');
    await pollUntil(async () => (await serverText(doc)) === converged, 20_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);

    for (let round = 0; round < 6; round++) {
      const serverMarker = `S${round}-server-line`;
      const diskMarker = `D${round}-disk-line`;

      writeFileSync(join(folder, `${doc}.md`), `${converged}${diskMarker}\n`, 'utf-8');
      await sleep(10);
      client.doc.transact(() => {
        client.ytext.insert(0, `${serverMarker}\n`);
      });

      await pollUntil(async () => {
        const f = fileText(`${doc}.md`);
        if (
          f === null ||
          f !== (await serverText(doc)) ||
          !f.includes(serverMarker) ||
          !f.includes(diskMarker)
        )
          return false;
        converged = f;
        return true;
      }, 120_000);
    }

    const key: DocKey = { workspaceId: `ws-${prefix}`, docId: doc };
    expect(withCustody((c) => c.readConflicts(key))).toHaveLength(0);
  }, 800_000);

  test('a regime-cliff merge escalates to a durable conflict and the doc holds', async () => {
    const prefix = `cliff-${crypto.randomUUID().slice(0, 8)}`;
    const doc = `${prefix}-doc`;
    await startCoordinator(prefix);

    const para = (tag: string, i: number): string => `${tag} paragraph ${i} ${'x'.repeat(80)}\n\n`;
    let base = '# Cliff\n\n';
    for (let i = 0; i < 700; i++) base += para('base', i);
    writeFileSync(join(folder, `${doc}.md`), base, 'utf-8');
    await pollUntil(async () => (await serverText(doc)) === base, 30_000);

    const client = await createTestClient(server.port, doc, { skipInvariantWatcher: true });
    clients.push(client);

    let oursTail = '';
    for (let i = 0; i < 700; i++) oursTail += para('ours', i);
    let theirsHead = '';
    for (let i = 0; i < 700; i++) theirsHead += para('theirs', i);

    writeFileSync(join(folder, `${doc}.md`), base + oursTail, 'utf-8');
    await sleep(10);
    client.doc.transact(() => {
      client.ytext.insert(0, theirsHead);
    });

    const key: DocKey = { workspaceId: `ws-${prefix}`, docId: doc };
    await pollUntil(() => withCustody((c) => c.readConflicts(key).length > 0), 60_000);

    const conflicts = withCustody((c) => c.readConflicts(key));
    expect(conflicts.length).toBeGreaterThan(0);

    const merges = exporter
      .getFinishedSpans()
      .filter((s) => s.name === 'daemon.merge' && s.attributes['doc.name'] === doc);
    expect(merges.some((s) => s.attributes['merge.decision'] === 'conflict')).toBe(true);

    const after = `${prefix}-after`;
    const afterBody = '# After the cliff\n\nstill syncing\n';
    writeFileSync(join(folder, `${after}.md`), afterBody, 'utf-8');
    await pollUntil(async () => (await serverText(after)) === afterBody, 30_000);
  }, 180_000);
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
