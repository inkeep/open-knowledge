import { lstatSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { lstat, unlink } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ASSET_EXTENSIONS } from '@inkeep/openknowledge-core';
import { CLOUD_FOLDER_ASSET_HOLD_REASONS } from '@inkeep/openknowledge-core/desktop-bridge';
import { NAME_ONLY_SCOPE } from '@inkeep/openknowledge-core/route-admit';
import {
  type Attributes,
  type AttributeValue,
  context,
  metrics,
  propagation,
  SpanStatusCode,
  trace,
} from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { LINK_FIX_TRIGGERS, SYNC_MODES, UPLOAD_END_MODES } from './asset-model.ts';
import { CustodyStore, type DocKey, type Settlement } from './custody-store.ts';
import { bindGuardedDoc, DocNotFoundError } from './doc-connection.ts';
import { createLaneRouter, nameRouter, ROUTE_OUTCOMES, routeOutcomeOf } from './lane.ts';
import { createDaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';
import {
  countAssetDrained,
  countAssetLinkFix,
  countAssetRefused,
  countAssetRouted,
  countAssetStaged,
  countAssetUploaded,
  countDiskFullHold,
  countOwedEnd,
  countOwnerHold,
  countStagingRecovered,
  recordStagedFiles,
  routedExtOf,
  shutdownDaemonTelemetry,
  traceHeaders,
} from './telemetry.ts';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';

const KEY: DocKey = { workspaceId: 'ws', docId: 'notes/probe' };

function settlement(seq: number): Settlement {
  return {
    key: KEY,
    seq,
    replicaUpdate: new Uint8Array([1, 2, 3]),
    baseBytes: new TextEncoder().encode('hello'),
    pendingOps: undefined,
    mapping: undefined,
  };
}

function openStore(): { store: CustodyStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ok-daemon-telemetry-'));
  return { store: CustodyStore.open(join(dir, 'custody.db')), dir };
}

describe('without an SDK registered (must-not-fire)', () => {
  test('instrumented custody commit records durably and emits no recording span', () => {
    const { store, dir } = openStore();
    try {
      store.commit(settlement(1));
      expect(store.readReplica(KEY)?.seq).toBe(1);
      const probe = trace.getTracer('probe').startSpan('probe');
      expect(probe.isRecording()).toBe(false);
      probe.end();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('traceHeaders returns base headers unchanged', () => {
    const headers = traceHeaders({ 'content-type': 'application/json' });
    expect(headers).toEqual({ 'content-type': 'application/json' });
  });
});

describe('with an in-memory SDK registered (must-fire)', () => {
  const exporter = new InMemorySpanExporter();
  let notFoundServer: Server;
  let notFoundUrl: string;

  beforeAll(async () => {
    const provider = new BasicTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    trace.setGlobalTracerProvider(provider);
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    context.setGlobalContextManager(new AsyncLocalStorageContextManager());

    notFoundServer = createServer((_req, res) => {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          code: 'NOT_FOUND',
          message: 'Document not found',
        }),
      );
    });
    await new Promise<void>((resolve) => notFoundServer.listen(0, '127.0.0.1', resolve));
    const address = notFoundServer.address() as AddressInfo;
    notFoundUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await restoreTestTelemetryAfter(
      () =>
        new Promise<void>((resolve, reject) =>
          notFoundServer.close((err) => (err ? reject(err) : resolve())),
        ),
      () => {
        trace.disable();
        propagation.disable();
        context.disable();
      },
    );
  });

  test('custody commit emits daemon.custody.commit with doc attributes', () => {
    exporter.reset();
    const { store, dir } = openStore();
    try {
      store.commit(settlement(1));
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
    const spans = exporter.getFinishedSpans().filter((s) => s.name === 'daemon.custody.commit');
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes['doc.name']).toBe('notes/probe');
    expect(spans[0]?.attributes['doc.seq']).toBe(1);
  });

  test('a refused bind emits an error daemon.room.bind span', async () => {
    exporter.reset();
    await expect(
      bindGuardedDoc({
        serverUrl: notFoundUrl,
        documentPath: 'missing-doc',
        path: 'missing-doc.md',
      }),
    ).rejects.toBeInstanceOf(DocNotFoundError);
    const spans = exporter.getFinishedSpans().filter((s) => s.name === 'daemon.room.bind');
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes['doc.name']).toBe('missing-doc');
    expect(spans[0]?.status.code).toBe(SpanStatusCode.ERROR);
    expect(spans[0]?.events.some((e) => e.name === 'exception')).toBe(true);
  });

  test('traceHeaders carries the active span context as traceparent', () => {
    exporter.reset();
    const tracer = trace.getTracer('test');
    let traceId = '';
    let headers: Record<string, string> = {};
    tracer.startActiveSpan('parent', (span) => {
      traceId = span.spanContext().traceId;
      headers = traceHeaders({ 'content-type': 'application/json' });
      span.end();
    });
    expect(headers['content-type']).toBe('application/json');
    expect(headers.traceparent).toContain(traceId);
  });
});

class CollectingReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

interface MetricPoint {
  readonly metric: string;
  readonly attributes: Attributes;
  readonly value: number;
}

describe('staging asset metrics on an in-memory metrics SDK', () => {
  let reader: CollectingReader;
  let provider: MeterProvider;

  beforeEach(async () => {
    await shutdownDaemonTelemetry();
    reader = new CollectingReader();
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    metrics.disable();
    await provider.shutdown();
    await shutdownDaemonTelemetry();
  });

  async function points(): Promise<MetricPoint[]> {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics.flatMap((metric) =>
        metric.dataPoints.map((point) => ({
          metric: metric.descriptor.name,
          attributes: point.attributes,
          value: point.value as number,
        })),
      ),
    );
  }

  test.each([
    {
      name: 'a staged file',
      count: () => countAssetStaged('upload-only'),
      metric: 'ok.daemon.asset.staged_total',
      attributes: { root: 'staging' },
    },
    {
      name: 'an upload the cloud already held',
      count: () => countAssetUploaded('two-way', 'deduped'),
      metric: 'ok.daemon.asset.uploaded_total',
      attributes: { root: 'folder', answer: 'deduped' },
    },
    {
      name: 'a held staged file',
      count: () => countAssetRefused('lost-access', 'upload-only'),
      metric: 'ok.daemon.asset.refused_total',
      attributes: { reason: 'lost-access', root: 'staging' },
    },
    {
      name: 'a resumed drain',
      count: () => countAssetDrained('resumed'),
      metric: 'ok.daemon.asset.drained_total',
      attributes: { trigger: 'resumed' },
    },
    {
      name: 'a link fix in a staging folder',
      count: () => countAssetLinkFix('naming', 'not-linked', 'upload-only'),
      metric: 'ok.daemon.asset.link_fixes_total',
      attributes: { trigger: 'naming', outcome: 'not-linked', root: 'staging' },
    },
    {
      name: 'an owner-check hold',
      count: () => countOwnerHold('principal-mismatch', 'two-way'),
      metric: 'ok.daemon.asset.owner_holds_total',
      attributes: { source: 'principal-mismatch', root: 'folder' },
    },
    {
      name: 'a replayed owed end',
      count: () => countOwedEnd('replayed', 'discard'),
      metric: 'ok.daemon.asset.owed_ends_total',
      attributes: { transition: 'replayed', end: 'discard' },
    },
    {
      name: 'an armed disk-full hold',
      count: () => countDiskFullHold('armed'),
      metric: 'ok.daemon.disk_full_holds_total',
      attributes: { transition: 'armed' },
    },
    {
      name: 'a released disk-full hold',
      count: () => countDiskFullHold('released'),
      metric: 'ok.daemon.disk_full_holds_total',
      attributes: { transition: 'released' },
    },
  ])(
    '$name adds one point to its own metric and nothing to any other',
    async ({ count, metric, attributes }) => {
      count();

      expect(await points()).toEqual([{ metric, attributes, value: 1 }]);
    },
  );

  test('the staged-files gauge reports the latest launch sweep count, not a running total', async () => {
    recordStagedFiles(3);
    recordStagedFiles(1);

    expect(await points()).toEqual([
      { metric: 'ok.daemon.asset.staged_files', attributes: {}, value: 1 },
    ]);
  });

  test('a start recovering staging copies an earlier run left counts each outcome by its copies and nothing for an outcome none reached', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-telemetry-staging-')));
    const { store, dir } = openStore();
    const workspaceId = 'ws-staging';
    const leftBehind = (relPath: string, content: string, inode: 'recorded' | 'unrecorded') => {
      store.recordStagingCopy(workspaceId, { relPath, runId: 'killed-run', recordedMs: 1 });
      writeFileSync(join(folder, relPath), content);
      if (inode === 'recorded') {
        store.identifyStagingCopy(workspaceId, relPath, lstatSync(join(folder, relPath)).ino);
      }
    };
    try {
      leftBehind('first.png.tmp.a', 'download bytes', 'recorded');
      leftBehind('second.png.tmp.b', 'download bytes', 'recorded');
      leftBehind('saved.png.tmp.c', 'bytes nobody recorded', 'unrecorded');
      leftBehind('locked.png.tmp.d', 'download bytes', 'recorded');
      store.recordStagingCopy(workspaceId, {
        relPath: 'gone.png.tmp.e',
        runId: 'killed-run',
        recordedMs: 1,
      });

      await new StagingCopies({
        custody: store,
        workspaceId,
        boundFolder: folder,
        logger: createDaemonLogger('telemetry-staging', { level: 'silent' }),
        fs: {
          lstat,
          unlink: async (absPath) => {
            if (absPath.endsWith('locked.png.tmp.d')) {
              throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
            }
            await unlink(absPath);
          },
        },
      }).recoverLeftBehind();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    }

    const metric = 'ok.daemon.staging_copies_recovered_total';
    const recovered = await points();
    expect(recovered).toHaveLength(3);
    expect(recovered).toEqual(
      expect.arrayContaining([
        { metric, attributes: { outcome: 'removed' }, value: 2 },
        { metric, attributes: { outcome: 'kept' }, value: 1 },
        { metric, attributes: { outcome: 'failed' }, value: 1 },
      ]),
    );
  });

  test('a start with no staging copies left behind records no recovery point', async () => {
    const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-daemon-telemetry-staging-')));
    const { store, dir } = openStore();
    try {
      await new StagingCopies({
        custody: store,
        workspaceId: 'ws-staging',
        boundFolder: folder,
        logger: createDaemonLogger('telemetry-staging', { level: 'silent' }),
      }).recoverLeftBehind();
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
      rmSync(folder, { recursive: true, force: true });
    }

    expect(await points()).toEqual([]);
  });

  test('every staging metric attribute is a bounded enum value, never a path or a name', async () => {
    const holdReasons = [...CLOUD_FOLDER_ASSET_HOLD_REASONS, 'permission', 'path-refused'] as const;
    const linkOutcomes = [
      'rewritten',
      'already-linked',
      'removed',
      'page-gone',
      'refused',
      'not-linked',
    ] as const;
    for (const mode of SYNC_MODES) {
      countAssetStaged(mode);
      for (const answer of ['completed', 'deduped'] as const) countAssetUploaded(mode, answer);
      for (const reason of holdReasons) countAssetRefused(reason, mode);
      for (const trigger of [...LINK_FIX_TRIGGERS, 'remove'] as const) {
        for (const outcome of linkOutcomes) countAssetLinkFix(trigger, outcome, mode);
      }
      for (const source of ['owner-check', 'not-uploader', 'principal-mismatch'] as const) {
        countOwnerHold(source, mode);
      }
    }
    for (const trigger of ['settled', 'resumed'] as const) countAssetDrained(trigger);
    for (const transition of ['recorded', 'replayed', 'refused'] as const) {
      for (const end of UPLOAD_END_MODES) countOwedEnd(transition, end);
    }
    for (const transition of ['armed', 'released'] as const) countDiskFullHold(transition);
    for (const outcome of ['removed', 'kept', 'failed'] as const) countStagingRecovered(outcome, 2);
    recordStagedFiles(2);

    const valuesByKey = new Map<string, Set<AttributeValue | undefined>>();
    for (const point of await points()) {
      for (const [key, value] of Object.entries(point.attributes)) {
        valuesByKey.set(key, (valuesByKey.get(key) ?? new Set()).add(value));
      }
    }

    expect([...valuesByKey.keys()].sort()).toEqual([
      'answer',
      'end',
      'outcome',
      'reason',
      'root',
      'source',
      'transition',
      'trigger',
    ]);
    expect([...(valuesByKey.get('root') ?? [])].sort()).toEqual(['folder', 'staging']);
    for (const [key, values] of valuesByKey) {
      expect(values.size, key).toBeLessThanOrEqual(holdReasons.length);
      for (const value of values) {
        expect(typeof value, key).toBe('string');
        expect(String(value), key).toMatch(/^[a-z][a-z-]*$/);
      }
    }
  });
});

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe('folder routing metrics on an in-memory metrics SDK', () => {
  let reader: CollectingReader;
  let provider: MeterProvider;

  beforeEach(async () => {
    await shutdownDaemonTelemetry();
    reader = new CollectingReader();
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    metrics.disable();
    await provider.shutdown();
    await shutdownDaemonTelemetry();
  });

  test('a routed path is bucketed by its own extension, case folded, with unknown and missing extensions in fixed buckets', () => {
    expect(
      [
        'notes/Plan.MD',
        'deck.Key',
        'src/a.ts',
        'archive.tar.gz',
        'Makefile',
        '.gitignore',
        'x.',
      ].map(routedExtOf),
    ).toEqual(['md', 'key', 'other', 'gz', 'none', 'none', 'other']);
  });

  test('routing outcomes name the floor for withheld secrets and reserved paths, and synced for either lane', () => {
    const sizing = createLaneRouter({
      scope: { ...NAME_ONLY_SCOPE, maxFileBytes: 0 },
      fileAt: (relPath) => ({ relPath, readSize: () => 1 }),
    });
    const ignoring = createLaneRouter({ scope: { refusal: () => 'ignored' } });
    const pageless = createLaneRouter({ scope: NAME_ONLY_SCOPE, mode: 'upload-only' });

    expect(
      [
        nameRouter.route('notes.md'),
        nameRouter.route('data.json'),
        nameRouter.route('.envrc'),
        nameRouter.route('.git/config'),
        nameRouter.route('a/../b.png'),
        nameRouter.route('images/._photo.png'),
        sizing.route('video.mp4'),
        ignoring.route('dist/app.js'),
        pageless.route('notes.md'),
      ].map(routeOutcomeOf),
    ).toEqual([
      'synced',
      'synced',
      'floor',
      'floor',
      'name',
      'ignored',
      'size',
      'ignored',
      'ignored',
    ]);
  });

  test('over generated names, the routing counter carries only a lane, an outcome and an extension bucket from fixed sets, and never a name', async () => {
    const random = seededRandom(0x8766);
    const pick = <T>(items: readonly T[]): T => {
      const item = items[Math.floor(random() * items.length)];
      if (item === undefined) throw new Error('pick from an empty list');
      return item;
    };
    const token = (length: number) =>
      Array.from({ length }, () => pick([...'abcdefghijklmnopqrstuvwxyz0123456789'])).join('');
    const routers = [
      nameRouter,
      createLaneRouter({ scope: { refusal: () => 'ignored' } }),
      createLaneRouter({
        scope: { ...NAME_ONLY_SCOPE, maxFileBytes: 0 },
        fileAt: (relPath) => ({ relPath, readSize: () => 1 }),
      }),
    ];
    const generated: string[] = [];
    for (let index = 0; index < 500; index++) {
      const stem = `n${token(12)}`;
      generated.push(stem);
      const dir = pick(['', `${token(8)}/`, `${token(6)}/${token(6)}/`, '../', '.git/']);
      const name = pick([
        `${stem}.${pick(['md', 'MDX', 'png', 'PDF', 'zip', 'json', 'key', 'ts', 'tfvars'])}`,
        `${stem}.zq${token(5)}`,
        stem,
        `.${stem}`,
        `._${stem}.png`,
        `${stem}.`,
      ]);
      const relPath = `${dir}${name}`;
      if (random() < 0.1) {
        countAssetRouted(
          'out-of-scope',
          pick(['symlink', 'special'] as const),
          routedExtOf(relPath),
        );
        continue;
      }
      const routed = pick(routers).route(relPath);
      countAssetRouted(routed.lane, routeOutcomeOf(routed), routedExtOf(relPath));
    }

    const { resourceMetrics } = await reader.collect();
    const routedPoints = resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics
        .filter((metric) => metric.descriptor.name === 'ok.daemon.asset.routed_total')
        .flatMap((metric) => metric.dataPoints.map((point) => point.attributes)),
    );
    const extBuckets = new Set([...ASSET_EXTENSIONS, 'md', 'mdx', 'none', 'other']);
    const seen = { lane: new Set<unknown>(), outcome: new Set<unknown>(), ext: new Set<unknown>() };
    for (const attributes of routedPoints) {
      expect(Object.keys(attributes).sort()).toEqual(['ext', 'lane', 'outcome']);
      seen.lane.add(attributes.lane);
      seen.outcome.add(attributes.outcome);
      seen.ext.add(attributes.ext);
      for (const value of Object.values(attributes)) {
        expect(generated.some((stem) => String(value).includes(stem))).toBe(false);
      }
    }
    expect([...seen.lane].sort()).toEqual(['asset', 'document', 'out-of-scope']);
    expect([...seen.outcome].sort()).toEqual([...ROUTE_OUTCOMES].sort());
    expect([...seen.ext].filter((ext) => !extBuckets.has(String(ext)))).toEqual([]);
    expect(seen.ext.has('other')).toBe(true);
    expect(seen.ext.has('none')).toBe(true);
  });
});
