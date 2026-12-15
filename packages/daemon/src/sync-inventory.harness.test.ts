import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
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
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  createTestServer,
  getServerState,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
  wait,
} from '../../app/tests/integration/test-harness.ts';
import type { DaemonEvent, DaemonEventListener } from './events.ts';
import { FAILURE_FIXTURES, type FailureInjector } from './failure-classes.ts';
import { listCloudDocNames } from './harness-fixture.test-helper.ts';
import { createDaemonLogger } from './logger.ts';
import { INVENTORY_MAX_READS_PER_TICK, SyncCoordinator } from './sync-coordinator.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';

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

describe('R8b the periodic local inventory is the backstop for missed watcher events', () => {
  let folder: string;
  let stateDir: string;
  const coordinators: SyncCoordinator[] = [];

  beforeEach(() => {
    exporter.reset();
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-inventory-folder-')));
    stateDir = mkdtempSync(join(tmpdir(), 'ok-daemon-inventory-state-'));
  });

  afterEach(async () => {
    for (const coordinator of coordinators.splice(0)) await coordinator.stop();
    rmSync(folder, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  });

  const silent = createDaemonLogger('inventory-e2e', { level: 'silent' });

  interface InventoryOverrides {
    readonly failureInjector?: FailureInjector;
    readonly onEvent?: DaemonEventListener;
  }

  async function startCoordinator(
    prefix: string,
    overrides: InventoryOverrides = {},
  ): Promise<SyncCoordinator> {
    const coordinator = await SyncCoordinator.start({
      folderSync: 'legacy-local',
      changeDriven: false,
      folder,
      serverUrl: server.baseUrl,
      workspaceId: `ws-${prefix}`,
      stateDir,
      watchFolder: false,
      syncTimeoutMs: 15_000,
      logger: silent,
      onEvent: overrides.onEvent,
      docFilter: (name) => name.startsWith(prefix),
      reconcileIntervalMs: 120,
      inventoryIntervalMs: 150,
      ...(overrides.failureInjector !== undefined && {
        failureInjector: overrides.failureInjector,
      }),
    });
    coordinators.push(coordinator);
    return coordinator;
  }

  function newPrefix(label: string): string {
    return `${label}-${crypto.randomUUID().slice(0, 8)}`;
  }

  function serverText(docName: string): string | null {
    return getServerState(server, docName)?.ytext.toString() ?? null;
  }

  function inventoryReads(): number[] {
    return exporter
      .getFinishedSpans()
      .filter((span) => span.name === 'daemon.inventory')
      .map((span) => Number(span.attributes['inventory.reads'] ?? 0));
  }

  function inventoryAttribute(name: string): number[] {
    return exporter
      .getFinishedSpans()
      .filter((span) => span.name === 'daemon.inventory')
      .map((span) => Number(span.attributes[name] ?? 0));
  }

  async function settleQuiet(): Promise<void> {
    await wait(600);
    exporter.reset();
    await pollUntil(() => inventoryReads().length >= 3, 10_000);
  }

  test('a file the watcher never reported is picked up within one interval', async () => {
    const prefix = newPrefix('missed-add');
    const doc = `${prefix}-note`;
    const body = '# Missed\n\nthe watcher batch never flushed\n';
    await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await pollUntil(() => serverText(doc) === body, 20_000);
    expect(serverText(doc)).toBe(body);
  }, 60_000);

  test('an unchanged folder is stat-only: the inventory reads nothing', async () => {
    const prefix = newPrefix('quiet');
    const doc = `${prefix}-note`;
    await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), '# Quiet\n\nbody\n', 'utf-8');
    await pollUntil(() => serverText(doc) !== null, 20_000);
    await settleQuiet();

    expect(inventoryReads().every((reads) => reads === 0)).toBe(true);
  }, 60_000);

  test('a touch reads once, refreshes the stat hints and then goes quiet again', async () => {
    const prefix = newPrefix('touched');
    const doc = `${prefix}-note`;
    const body = '# Touched\n\nbody\n';
    await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await pollUntil(() => serverText(doc) === body, 20_000);
    await settleQuiet();

    const later = new Date(Date.now() + 5_000);
    utimesSync(join(folder, `${doc}.md`), later, later);
    await pollUntil(() => inventoryReads().some((reads) => reads > 0), 10_000);

    await settleQuiet();
    expect(inventoryReads().every((reads) => reads === 0)).toBe(true);
    expect(serverText(doc)).toBe(body);
    expect(readFileSync(join(folder, `${doc}.md`), 'utf-8')).toBe(body);
  }, 60_000);

  test('a bound page rewritten as non-UTF-8 counts as a refused page, not as an unreadable file', async () => {
    const prefix = newPrefix('not-utf8');
    const doc = `${prefix}-note`;
    const body = '# Latin\n\nbody\n';
    await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await pollUntil(() => serverText(doc) === body, 20_000);
    exporter.reset();
    writeFileSync(join(folder, `${doc}.md`), Uint8Array.from([0x23, 0x20, 0xe9, 0x0a]));

    await pollUntil(
      () => inventoryAttribute('inventory.not_utf8').some((count) => count > 0),
      10_000,
    );
    expect(inventoryAttribute('inventory.unreadable').every((count) => count === 0)).toBe(true);
    expect(serverText(doc)).toBe(body);
  }, 60_000);

  test('a file removed while the watcher is quiet is deleted in the cloud too', async () => {
    const prefix = newPrefix('missed-unlink');
    const doc = `${prefix}-note`;
    const body = '# Removed\n\nbody\n';
    await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await pollUntil(() => serverText(doc) === body, 20_000);
    await wait(400);

    rmSync(join(folder, `${doc}.md`));
    await pollUntil(async () => !(await listCloudDocNames(server.baseUrl)).includes(doc), 20_000);
    expect(existsSync(join(folder, `${doc}.md`))).toBe(false);
  }, 60_000);

  test('an unreadable file is isolated: the pass continues and the cloud copy is not deleted', async () => {
    const prefix = newPrefix('unreadable');
    const locked = `${prefix}-locked`;
    const healthy = `${prefix}-healthy`;
    const body = '# Locked\n\nbody\n';
    const editedBody = '# Locked\n\nedited but unreadable\n';
    const healthyBody = '# Healthy\n\nbody\n';
    const isolated: {
      event: Extract<DaemonEvent, { kind: 'doc-stuck' }>;
      cloudText: string | null;
    }[] = [];
    let seedAcked = false;
    let locking = false;
    let editAtInventory = false;
    const coordinator = await startCoordinator(prefix, {
      onEvent: (event) => {
        if (event.kind === 'acked' && event.docName === locked) seedAcked = true;
        if (event.kind === 'doc-stuck' && event.docName === locked) {
          isolated.push({ event, cloudText: serverText(locked) });
        }
      },
      failureInjector: (site, target) => {
        if (editAtInventory && site === 'inventory' && target.docName === null) {
          editAtInventory = false;
          writeFileSync(join(folder, `${locked}.md`), editedBody, 'utf-8');
          writeFileSync(join(folder, `${healthy}.md`), healthyBody, 'utf-8');
        }
        return locking && site === 'inventory' && target.docName === locked
          ? FAILURE_FIXTURES.permission()
          : null;
      },
    });
    await coordinator.initialScanSettled;

    writeFileSync(join(folder, `${locked}.md`), body, 'utf-8');
    await pollUntil(() => seedAcked && serverText(locked) === body, 20_000);
    exporter.reset();

    locking = true;
    editAtInventory = true;

    await pollUntil(() => inventoryAttribute('inventory.unreadable').some((n) => n > 0), 20_000);
    await pollUntil(() => serverText(healthy) === healthyBody, 20_000);
    await coordinator.reconcileNow();
    await pollUntil(() => serverText(locked) === editedBody, 20_000);

    expect(isolated).toContainEqual({
      event: expect.objectContaining({ docName: locked, reason: 'permission', owner: 'user' }),
      cloudText: body,
    });
    expect(serverText(healthy)).toBe(healthyBody);
    expect(serverText(locked)).toBe(editedBody);
    expect(existsSync(join(folder, `${locked}.md`))).toBe(true);
  }, 60_000);

  test('a directory the walk cannot list never becomes a cloud deletion', async () => {
    const prefix = newPrefix('unlistable');
    const doc = `${prefix}-note`;
    const relPath = join('nested', `${doc}.md`);
    const body = '# Nested\n\nbody\n';
    let blocking = false;
    await startCoordinator(prefix, {
      failureInjector: (site, target) =>
        blocking && site === 'enumerate' && target.relPath === 'nested'
          ? FAILURE_FIXTURES.permission()
          : null,
    });

    mkdirSync(join(folder, 'nested'), { recursive: true });
    writeFileSync(join(folder, relPath), body, 'utf-8');
    await pollUntil(() => serverText(`nested/${doc}`) === body, 20_000);
    await wait(400);

    blocking = true;
    await wait(1_500);

    expect(serverText(`nested/${doc}`)).toBe(body);
    expect(await listCloudDocNames(server.baseUrl)).toContain(`nested/${doc}`);
    expect(existsSync(join(folder, relPath))).toBe(true);
  }, 60_000);

  test('a file past the per-tick read cap is still reached, pass after pass', async () => {
    const prefix = newPrefix('fairness');
    const stuckPrefix = `${prefix}-aaa`;
    const target = `${prefix}-zzz-target`;
    const body = '# Target\n\nthe file behind fifty unresolved ones\n';
    await startCoordinator(prefix, {
      failureInjector: (site, target) =>
        site === 'batch-op' && (target.docName ?? '').startsWith(stuckPrefix)
          ? FAILURE_FIXTURES.internal()
          : null,
    });

    for (let index = 0; index < INVENTORY_MAX_READS_PER_TICK; index++) {
      const name = `${stuckPrefix}-${String(index).padStart(3, '0')}`;
      writeFileSync(join(folder, `${name}.md`), `# Stuck ${index}\n\nbody\n`, 'utf-8');
    }
    writeFileSync(join(folder, `${target}.md`), body, 'utf-8');

    await pollUntil(() => serverText(target) === body, 30_000);
    expect(serverText(target)).toBe(body);
  }, 90_000);

  test('a pass that cannot read anything still stops at the per-tick cap', async () => {
    const prefix = newPrefix('unreadable-cap');
    const overflow = 5;
    let attempts = 0;
    let busiestPass = 0;
    await startCoordinator(prefix, {
      failureInjector: (site, target) => {
        if (site === 'batch-op') return FAILURE_FIXTURES.permission();
        if (site !== 'inventory') return null;
        if (target.relPath === null) {
          busiestPass = Math.max(busiestPass, attempts);
          attempts = 0;
          return null;
        }
        attempts++;
        return FAILURE_FIXTURES.permission();
      },
    });

    for (let index = 0; index < INVENTORY_MAX_READS_PER_TICK + overflow; index++) {
      const name = `${prefix}-${String(index).padStart(3, '0')}`;
      writeFileSync(join(folder, `${name}.md`), `# Locked ${index}\n\nbody\n`, 'utf-8');
    }

    await pollUntil(() => busiestPass > 0, 20_000);
    await wait(600);
    expect(busiestPass).toBeGreaterThan(0);
    expect(busiestPass).toBeLessThanOrEqual(INVENTORY_MAX_READS_PER_TICK);
  }, 90_000);

  test('rescan runs the inventory on demand', async () => {
    const prefix = newPrefix('rescan');
    const doc = `${prefix}-note`;
    const body = '# Rescan\n\nbody\n';
    const coordinator = await startCoordinator(prefix);

    writeFileSync(join(folder, `${doc}.md`), body, 'utf-8');
    await coordinator.rescan();
    await pollUntil(() => serverText(doc) === body, 20_000);
    expect(serverText(doc)).toBe(body);
  }, 60_000);
});
