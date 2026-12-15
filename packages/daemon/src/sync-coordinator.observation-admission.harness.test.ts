import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  createTestClient,
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestClient,
  type TestServer,
} from '../../app/tests/integration/test-harness.ts';
import { isErrno } from './errno.ts';
import type { DaemonEvent } from './events.ts';
import { FAILURE_FIXTURES, type FailureInjector } from './failure-classes.ts';
import { cloudDocumentText } from './harness-fixture.test-helper.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const saveAfterRead = vi.hoisted(() => ({
  pending: null as null | { relPath: string; save: (readText: string) => void },
}));

vi.mock('./doc-target.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./doc-target.ts')>();
  const savedAfter = <T extends { readonly kind: string }>(relPath: string, target: T): T => {
    const pending = saveAfterRead.pending;
    if (pending !== null && relPath === pending.relPath && 'text' in target) {
      saveAfterRead.pending = null;
      pending.save(String(target.text));
    }
    return target;
  };
  return {
    ...actual,
    resolveDocTarget: async (...args: Parameters<typeof actual.resolveDocTarget>) =>
      savedAfter(args[1], await actual.resolveDocTarget(...args)),
    resolveDocTargetWithin: async (
      ...args: Parameters<typeof actual.resolveDocTargetWithin<unknown>>
    ) => savedAfter(args[1], await actual.resolveDocTargetWithin(...args)),
  };
});

const captures = vi.hoisted(() => new Map<string, (capturePath: string) => Promise<void>>());

vi.mock('./materializer.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./materializer.ts')>();
  return {
    ...actual,
    Materializer: class extends actual.Materializer {
      constructor(config: ConstructorParameters<typeof actual.Materializer>[0]) {
        const fs = config.fsAdapter ?? actual.daemonFsAdapter;
        super({
          ...config,
          fsAdapter: {
            ...fs,
            rename: async (from, to) => {
              const capture = captures.get(from);
              await fs.rename(from, to);
              await capture?.(to);
            },
          },
        });
      }
    },
  };
});

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer({ debounce: 80, maxDebounce: 400 });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

interface Held {
  readonly captured: Promise<void>;
  release(): Promise<void>;
}

interface RigOptions {
  readonly host?: TestServer;
  readonly holdbackMs?: number;
  readonly failureInjector?: FailureInjector;
  readonly maxResidentBindings?: number;
  readonly admitsOtherDocument?: boolean;
  readonly diagnosticRefusals?: Array<{ site: string; docName: string; refusal: unknown }>;
}

async function rig(label: string, options: RigOptions = {}) {
  const host = options.host ?? server;
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `ok-admission-${label}-folder-`)));
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), `ok-admission-${label}-state-`)));
  const stem = `admission-${label}-${crypto.randomUUID()}`;
  const docName = `${stem}.md`;
  const otherDocName = `${stem}-other.md`;
  const otherRelPath = otherDocName;
  const relPath = docName;
  const absPath = join(folder, relPath);
  const base = `# ${docName}\n\nThe base paragraph.\n`;
  const events: DaemonEvent[] = [];
  const holds = new Map<
    string,
    {
      captured: PromiseWithResolvers<void>;
      release: PromiseWithResolvers<void>;
      done: Promise<void>[];
      released: boolean;
    }
  >();
  const peers: TestClient[] = [];
  let coordinator: SyncCoordinator | undefined;
  const realHandleBatch = SyncCoordinator.prototype.handleBatch;
  const spy = vi.spyOn(SyncCoordinator.prototype, 'handleBatch').mockImplementation(function (
    this: SyncCoordinator,
    batch,
  ) {
    for (const event of batch) {
      if (
        (event.kind !== 'add' && event.kind !== 'change') ||
        (event.relPath !== relPath && event.relPath !== otherRelPath)
      )
        continue;
      const hold = holds.get(event.content);
      if (hold !== undefined && !hold.released) {
        const done = hold.release.promise.then(() => realHandleBatch.call(this, batch));
        hold.done.push(done);
        hold.captured.resolve();
        return done;
      }
    }
    return realHandleBatch.call(this, batch);
  });
  onTestFinished(async () => {
    saveAfterRead.pending = null;
    spy.mockRestore();
    for (const hold of holds.values()) hold.release.resolve();
    await Promise.all([...holds.values()].flatMap((hold) => hold.done));
    await coordinator?.stop();
    for (const peer of peers) await peer.cleanup();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });
  writeFileSync(absPath, base);
  coordinator = await SyncCoordinator.start({
    folderSync: 'legacy-local',
    folder,
    stateDir,
    serverUrl: host.baseUrl,
    workspaceId: docName,
    changeDriven: false,
    docFilter: (name) =>
      name === docName || (options.admitsOtherDocument === true && name === otherDocName),
    logger:
      diagnosticLogger(options.diagnosticRefusals) ??
      createDaemonLogger(`admission-${label}`, { level: 'silent' }),
    onEvent: (event) => events.push(event),
    inventoryIntervalMs: 600_000,
    reconcileIntervalMs: 600_000,
    ...(options.holdbackMs !== undefined && { holdbackMs: options.holdbackMs }),
    ...(options.failureInjector !== undefined && { failureInjector: options.failureInjector }),
    ...(options.maxResidentBindings !== undefined && {
      maxResidentBindings: options.maxResidentBindings,
    }),
  });
  await coordinator.initialScanSettled;
  const serverText = () => cloudDocumentText(host.baseUrl, docName);
  await pollUntil(async () => (await serverText()) === base, 15_000);
  await pollUntil(
    () => events.some((event) => event.kind === 'acked' && event.docName === docName),
    15_000,
  );
  const started = coordinator;
  return {
    docName,
    stateDir,
    relPath,
    absPath,
    other: {
      docName: otherDocName,
      relPath: otherRelPath,
      absPath: join(folder, otherRelPath),
    },
    base,
    events,
    coordinator: started,
    hold(content: string): Held {
      const entry = {
        captured: Promise.withResolvers<void>(),
        release: Promise.withResolvers<void>(),
        done: [] as Promise<void>[],
        released: false,
      };
      holds.set(content, entry);
      return {
        captured: entry.captured.promise,
        release: async () => {
          entry.released = true;
          entry.release.resolve();
          await Promise.all(entry.done);
        },
      };
    },
    saveAfterNextRead(content: string): { readonly readBeforeSave: () => string | null } {
      let readBeforeSave: string | null = null;
      saveAfterRead.pending = {
        relPath,
        save: (readText) => {
          readBeforeSave = readText;
          writeFileSync(absPath, content);
        },
      };
      return { readBeforeSave: () => readBeforeSave };
    },
    async peer(): Promise<TestClient> {
      const client = await createTestClient(host.port, docName, { skipInvariantWatcher: true });
      peers.push(client);
      return client;
    },
    serverText,
    fileText: () => {
      try {
        return readFileSync(absPath, 'utf8');
      } catch (error) {
        if (isErrno(error, 'ENOENT')) return null;
        throw error;
      }
    },
    retained(): string[] {
      const db = new DatabaseSync(join(stateDir, 'custody.db'), { readOnly: true });
      try {
        return db
          .prepare('SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ?')
          .all(docName, docName)
          .map((row) => {
            if (!(row.bytes instanceof Uint8Array)) throw new Error('Expected retained bytes');
            return new TextDecoder().decode(row.bytes);
          });
      } finally {
        db.close();
      }
    },
  };
}

function diagnosticLogger(records: RigOptions['diagnosticRefusals']): DaemonLogger | undefined {
  if (records === undefined) return undefined;
  const capture = (obj: object, msg?: string) => {
    if (msg !== 'a sync operation waits until local changes settle') return;
    const record = obj as { site?: unknown; docName?: unknown; refusal?: unknown };
    if (typeof record.site !== 'string' || typeof record.docName !== 'string') return;
    records.push({ site: record.site, docName: record.docName, refusal: record.refusal });
    if (records.length > 8) records.shift();
  };
  return { debug: capture, info: () => {}, warn: () => {}, error: () => {} };
}

describe('folder observation admission', () => {
  test('two outside saves read before admission with an unchanged cloud sync the newer save without a conflict', async () => {
    const r = await rig('two-saves');
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    const heldX = r.hold(x);
    const heldY = r.hold(y);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    writeFileSync(r.absPath, y);
    await heldY.captured;
    await heldX.release();
    await heldY.release();
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    await expect.poll(r.serverText, { timeout: 15_000 }).toBe(y);
    expect(r.fileText()).toBe(y);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('an outside save superseded by a newer save that restores the synced text opens no conflict with an unchanged cloud', async () => {
    const r = await rig('restored-base');
    const x = `${r.base}first outside save\n`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    const heldRestore = r.hold(r.base);
    writeFileSync(r.absPath, r.base);
    await heldRestore.captured;
    await heldX.release();
    await heldRestore.release();
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(r.base);
    expect(r.fileText()).toBe(r.base);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('three outside saves read before admission with an unchanged cloud sync the newest save without a conflict', async () => {
    const r = await rig('three-saves');
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    const z = `${y}third outside save\n`;
    const heldX = r.hold(x);
    const heldY = r.hold(y);
    const heldZ = r.hold(z);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    writeFileSync(r.absPath, y);
    await heldY.captured;
    writeFileSync(r.absPath, z);
    await heldZ.captured;
    await heldX.release();
    await heldY.release();
    await heldZ.release();
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    await expect.poll(r.serverText, { timeout: 15_000 }).toBe(z);
    expect(r.fileText()).toBe(z);
    expect(r.retained()).toEqual(expect.arrayContaining([x, y]));
  }, 60_000);

  test('an outside save delivered after its newer save holds the newer save until it is classified, then opens no conflict', async () => {
    const r = await rig('out-of-order');
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    writeFileSync(r.absPath, y);
    await pollUntil(() => r.coordinator.settlingDetail().hintCount === 1, 15_000);
    await r.coordinator.reconcileServerIndex();
    expect(await r.serverText()).toBe(r.base);
    await heldX.release();
    await pollUntil(async () => (await r.serverText()) === y, 15_000);
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(y);
    expect(r.fileText()).toBe(y);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('a cloud edit to a file whose outside save is still unclassified waits, then merges with that save without a conflict', async () => {
    const r = await rig('merge-consumed');
    const peer = await r.peer();
    const x = `${r.base}outside line\n`;
    const merged = `peer line\n${x}`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    peer.doc.transact(() => peer.ytext.insert(0, 'peer line\n'));
    await pollUntil(async () => (await r.serverText()) === `peer line\n${r.base}`, 15_000);
    await r.coordinator.reconcileServerIndex();
    expect(r.fileText()).toBe(x);
    await heldX.release();
    await pollUntil(
      async () => r.fileText() === merged && (await r.serverText()) === merged,
      30_000,
    );
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(merged);
    expect(r.fileText()).toBe(merged);
  }, 60_000);

  test('a cloud edit that arrives before the watcher read an outside save waits for that read, then merges without a conflict', async () => {
    const r = await rig('consumed-first', { holdbackMs: 1200 });
    const peer = await r.peer();
    const x = `${r.base}outside line\n`;
    const merged = `peer line\n${x}`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    peer.doc.transact(() => peer.ytext.insert(0, 'peer line\n'));
    await pollUntil(async () => (await r.serverText()) === `peer line\n${r.base}`, 15_000);
    await r.coordinator.reconcileServerIndex();
    expect(r.fileText()).toBe(x);
    await heldX.captured;
    expect(r.fileText()).toBe(x);
    await heldX.release();
    await pollUntil(
      async () => r.fileText() === merged && (await r.serverText()) === merged,
      30_000,
    );
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(merged);
    expect(r.fileText()).toBe(merged);
  }, 60_000);

  test('an outside save superseded by a newer save a cloud merge consumed opens no conflict', async () => {
    const r = await rig('merge-newer');
    const peer = await r.peer();
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    const merged = `peer line\n${y}`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    const heldY = r.hold(y);
    writeFileSync(r.absPath, y);
    await heldY.captured;
    peer.doc.transact(() => peer.ytext.insert(0, 'peer line\n'));
    await pollUntil(async () => (await r.serverText()) === `peer line\n${r.base}`, 15_000);
    expect(r.fileText()).toBe(y);
    await heldX.release();
    await heldY.release();
    await pollUntil(
      async () => r.fileText() === merged && (await r.serverText()) === merged,
      30_000,
    );
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(merged);
    expect(r.fileText()).toBe(merged);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('an outside save superseded by a newer save the heal pass pushed opens no conflict', async () => {
    const r = await rig('heal-newer', { maxResidentBindings: 1, admitsOtherDocument: true });
    const otherText = `# ${r.other.docName}\n\nAnother document.\n`;
    const heldOther = r.hold(otherText);
    writeFileSync(r.other.absPath, otherText);
    await heldOther.captured;
    await heldOther.release();
    await pollUntil(
      () => getServerState(server, r.other.docName)?.ytext.toString() === otherText,
      15_000,
    );
    expect(r.coordinator.residentBindingCount).toBe(1);
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    const heldY = r.hold(y);
    writeFileSync(r.absPath, y);
    await heldY.captured;
    await r.coordinator.reconcileServerIndex();
    expect(await r.serverText()).toBe(r.base);
    await heldX.release();
    await heldY.release();
    await pollUntil(async () => (await r.serverText()) === y, 15_000);
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    expect(await r.serverText()).toBe(y);
    expect(r.fileText()).toBe(y);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('an outside save a scan read before a newer save syncs the newer save without a conflict', async () => {
    const r = await rig('inventory');
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    writeFileSync(r.absPath, x);
    const saved = r.saveAfterNextRead(y);
    await r.coordinator.rescan();
    await pollUntil(() => saved.readBeforeSave() !== null, 15_000);
    expect(saved.readBeforeSave()).toBe(x);
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.coordinator.stuckDocs().find((doc) => doc.docName === r.docName)).toBeUndefined();
    await expect.poll(r.serverText, { timeout: 15_000 }).toBe(y);
    expect(r.fileText()).toBe(y);
    expect(r.retained()).toContain(x);
  }, 60_000);

  test('an outside save a retry read before a newer save syncs the newer save without a conflict on a stable-ID provider', async () => {
    const host = await createTestServer({ debounce: 80, maxDebounce: 400 });
    let cloudCoordinator: SyncCoordinator | undefined;
    onTestFinished(async () => {
      await cloudCoordinator?.stop();
      await host.cleanup();
    });
    let failNextPushOf: string | null = null;
    const r = await rig('retry', {
      host,
      failureInjector: (site, context) => {
        if (site !== 'batch-op' || failNextPushOf === null || context.docName !== failNextPushOf)
          return null;
        failNextPushOf = null;
        return FAILURE_FIXTURES.internal();
      },
    });
    cloudCoordinator = r.coordinator;
    const x = `${r.base}first outside save\n`;
    const y = `${x}second outside save\n`;
    failNextPushOf = r.docName;
    writeFileSync(r.absPath, x);
    await pollUntil(
      () => r.coordinator.stuckDocs().some((doc) => doc.docName === r.docName),
      15_000,
    );
    const saved = r.saveAfterNextRead(y);
    expect(await r.coordinator.retryDoc(r.docName)).toEqual({ ok: true });
    expect(saved.readBeforeSave()).toBe(x);
    await expect.poll(r.serverText, { timeout: 15_000 }).toBe(y);
    await pollUntil(
      () => r.coordinator.stuckDocs().every((doc) => doc.docName !== r.docName),
      15_000,
    );
    expect(await r.coordinator.conflictContent(r.docName)).toBeNull();
    expect(r.fileText()).toBe(y);
    expect(r.coordinator.documentRecoveryProvider).toEqual({ kind: 'supported' });
    const observer = new DatabaseSync(join(r.stateDir, 'custody.db'), { readOnly: true });
    try {
      expect(
        observer
          .prepare('SELECT DISTINCT account_id FROM recovery_episode WHERE doc_id = ?')
          .all(r.docName),
      ).toEqual([{ account_id: 'local-anonymous' }]);
    } finally {
      observer.close();
    }
  }, 60_000);

  test('two watcher events for one path in one batch, both read after an outside save, report one push', async () => {
    const r = await rig('one-batch');
    const edited = `${r.base}edited on disk\n`;
    const mark = r.events.length;
    writeFileSync(r.absPath, edited);
    await r.coordinator.handleBatch([
      { kind: 'add', relPath: r.relPath, absPath: r.absPath, content: edited },
      { kind: 'change', relPath: r.relPath, absPath: r.absPath, content: edited },
    ]);
    await pollUntil(async () => (await r.serverText()) === edited, 15_000);
    await pollUntil(
      () =>
        r.events.slice(mark).some((event) => event.kind === 'acked' && event.docName === r.docName),
      15_000,
    );
    await r.coordinator.reconcileServerIndex();
    const delivery = r.events
      .slice(mark)
      .filter(
        (event) =>
          (event.kind === 'pushed' || event.kind === 'acked') && event.docName === r.docName,
      )
      .map((event) => event.kind);
    expect(delivery).toEqual(['pushed', 'acked']);
  }, 60_000);

  test('an outside save superseded by a newer save that empties the file keeps the emptied save as the folder version of the conflict', async () => {
    const diagnosticRefusals: NonNullable<RigOptions['diagnosticRefusals']> = [];
    const r = await rig('emptied-newer', { diagnosticRefusals });
    const x = `${r.base}first outside save\n`;
    const e = 'short\n';
    const heldX = r.hold(x);
    writeFileSync(r.absPath, x);
    await heldX.captured;
    writeFileSync(r.absPath, e);
    await pollUntil(() => r.coordinator.settlingDetail().hintCount === 1, 15_000);
    await heldX.release();
    await pollUntil(
      () =>
        r.coordinator.stuckDocs().some((doc) => doc.docName === r.docName) &&
        r.fileText() === r.base,
      15_000,
    );
    await r.coordinator.settled;
    expect(r.coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
    const view = await r.coordinator.conflictContent(r.docName);
    expect(view).toMatchObject({ reason: 'suspect-emptying', ours: e });
    expect(r.coordinator.stuckDocs()).toContainEqual(
      expect.objectContaining({ docName: r.docName, reason: 'conflict' }),
    );
    expect(r.retained()).toContain(x);
    const resolution = await r.coordinator.resolveDoc(
      r.docName,
      { strategy: 'cloud' },
      view?.revision,
    );
    expect(
      resolution,
      `captured admission refusals: ${JSON.stringify(diagnosticRefusals)}`,
    ).toEqual({
      ok: true,
    });
    expect(r.retained()).toContain(e);
  }, 60_000);

  test.each(['own', 'recreated', 'capture-replaced'] as const)(
    'an outside save superseded by a newer save the heal pass found emptied keeps the emptied save as the folder version of the conflict: %s',
    async (interference) => {
      let captured = false;
      const r = await rig('heal-emptied-newer', {
        maxResidentBindings: 1,
        admitsOtherDocument: true,
      });
      const otherText = `# ${r.other.docName}\n\nAnother document.\n`;
      const heldOther = r.hold(otherText);
      writeFileSync(r.other.absPath, otherText);
      await heldOther.captured;
      await heldOther.release();
      await pollUntil(
        () => getServerState(server, r.other.docName)?.ytext.toString() === otherText,
        15_000,
      );
      expect(r.coordinator.residentBindingCount).toBe(1);
      const x = `${r.base}first outside save\n`;
      const e = 'short\n';
      const heldX = r.hold(x);
      writeFileSync(r.absPath, x);
      await heldX.captured;
      const heldE = r.hold(e);
      writeFileSync(r.absPath, e);
      await heldE.captured;
      await r.coordinator.reconcileServerIndex();
      expect(r.fileText()).toBe(e);
      await heldX.release();
      await heldE.release();
      await pollUntil(
        () =>
          r.coordinator.stuckDocs().some((doc) => doc.docName === r.docName) &&
          r.fileText() === r.base,
        15_000,
      );
      expect(r.coordinator.stuckDocs()).toContainEqual(
        expect.objectContaining({ docName: r.docName, reason: 'conflict' }),
      );
      expect(r.retained()).toContain(x);
      await r.coordinator.settled;
      expect(r.coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
      const view = await r.coordinator.conflictContent(r.docName);
      expect(view).toMatchObject({ reason: 'suspect-emptying', ours: e });
      const outside = `${r.base}outside edit during publication\n`;
      let preservedCapture: string | null = null;
      let captureNotification: Promise<void> | null = null;
      let capturedTarget: string | null | undefined;
      let capturedStatus: ReturnType<SyncCoordinator['safetyStatus']> | null = null;
      let capturedPath: string | null = null;
      let capturedAt = 0;
      captures.set(r.absPath, async (to) => {
        if (captured) return;
        captured = true;
        capturedAt = Date.now();
        capturedPath = to;
        capturedTarget = r.fileText();
        if (interference === 'capture-replaced') {
          preservedCapture = `${to}.retained`;
          renameSync(to, preservedCapture);
          writeFileSync(to, 'an unrelated capture file\n');
        }
        if (interference === 'recreated') {
          writeFileSync(r.absPath, outside);
          captureNotification = r.coordinator.handleBatch([
            { kind: 'change', relPath: r.relPath, absPath: r.absPath, content: outside },
          ]);
        } else {
          captureNotification = r.coordinator.handleBatch([
            { kind: 'unlink', relPath: r.relPath, absPath: r.absPath },
          ]);
        }
        capturedStatus = r.coordinator.safetyStatus();
      });
      onTestFinished(() => captures.delete(r.absPath));
      const result = await r.coordinator.resolveDoc(
        r.docName,
        { strategy: 'cloud' },
        view?.revision,
      );
      await captureNotification;
      expect(captured).toBe(true);
      expect(capturedTarget).toBeNull();
      expect(capturedStatus, JSON.stringify(result)).toMatchObject({
        phase: interference === 'own' ? 'ready' : 'settling',
        holds: [],
      });
      if (interference === 'own') {
        expect(result).toEqual({ ok: true });
        expect(r.fileText()).toBe(r.base);
        unlinkSync(r.absPath);
        const outsideDeletion = r.coordinator.handleBatch([
          { kind: 'unlink', relPath: r.relPath, absPath: r.absPath },
        ]);
        expect(r.coordinator.safetyStatus()).toMatchObject({ phase: 'settling', holds: [] });
        await outsideDeletion;
      } else {
        expect(result).toMatchObject({
          ok: false,
          reason: interference === 'recreated' ? 'stale' : 'error',
          message:
            interference === 'recreated'
              ? expect.stringContaining('changed on disk while the conflict was being resolved')
              : 'folder sync is not admitting changes (phase); local-landing did not run',
        });
        if (interference === 'recreated') {
          expect(r.fileText()).toBe(outside);
          await r.coordinator.settled;
          expect(r.coordinator.safetyStatus()).toMatchObject({ phase: 'ready', holds: [] });
          if (capturedPath === null) throw new Error('Expected a publication capture path');
          expect(readFileSync(capturedPath, 'utf8')).toBe(r.base);
          expect(Date.now() - capturedAt).toBeLessThan(10_000);
          unlinkSync(r.absPath);
          const outsideDeletion = r.coordinator.handleBatch([
            { kind: 'unlink', relPath: r.relPath, absPath: r.absPath },
          ]);
          expect(r.coordinator.safetyStatus(), JSON.stringify(result)).toMatchObject({
            phase: 'settling',
            holds: [],
          });
          await outsideDeletion;
        } else {
          if (preservedCapture === null)
            throw new Error('Expected the displaced file to be retained');
          expect(readFileSync(preservedCapture, 'utf8')).toBe(r.base);
        }
      }
      expect(r.retained()).toContain(e);
      expect(r.retained()).toContain(x);
    },
    60_000,
  );
});
