import {
  appendFileSync,
  chmodSync,
  lstatSync,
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
import { basename, join } from 'node:path';
import * as nativeConfig from '@inkeep/openknowledge-native-config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, type DocKey } from './custody-store.ts';
import {
  daemonFsAdapter,
  Materializer,
  type PublicationExchange,
  type PublicationFsAdapter,
} from './materializer.ts';
import { installMetricsRig, type MetricsRig } from './metric-points.test-helper.ts';
import {
  createNativeExchange,
  type NativeExchangeAddon,
  type NativeExchangeOptions,
} from './publication-exchange.ts';

const key: DocKey = { workspaceId: 'exchange-workspace', docId: 'exchange-document' };
const otherKey: DocKey = { workspaceId: 'exchange-workspace', docId: 'exchange-other' };
const A = 'AAAA\n';
const B = 'BBBB\n';
const C = 'CCCC\n';
const W = 'WWWW\n';
const encoder = new TextEncoder();
const swapping = process.platform !== 'win32';
const onMacOS = (options: NativeExchangeOptions = {}) =>
  createNativeExchange({ platform: 'darwin', ...options });

const FALLBACKS = 'ok.daemon.publication_exchange_fallbacks_total';

let rig: MetricsRig;

beforeAll(async () => {
  rig = await installMetricsRig();
});

afterAll(async () => {
  await rig.dispose();
});

async function fallbackCounts(): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const point of await rig.points(FALLBACKS)) {
    const reason = String(point.attributes.reason);
    counts[reason] = (counts[reason] ?? 0) + point.value;
  }
  return counts;
}

async function countedSince(before: Record<string, number>): Promise<Record<string, number>> {
  const counted: Record<string, number> = {};
  for (const [reason, count] of Object.entries(await fallbackCounts())) {
    const since = count - (before[reason] ?? 0);
    if (since !== 0) counted[reason] = since;
  }
  return counted;
}

interface LogRecord {
  readonly data: object;
  readonly message: string;
}

function capturingLog(): {
  readonly infos: LogRecord[];
  readonly warnings: LogRecord[];
  readonly errors: LogRecord[];
  info(data: object, message: string): void;
  warn(data: object, message: string): void;
  error(data: object, message: string): void;
} {
  const infos: LogRecord[] = [];
  const warnings: LogRecord[] = [];
  const errors: LogRecord[] = [];
  return {
    infos,
    warnings,
    errors,
    info: (data, message) => infos.push({ data, message }),
    warn: (data, message) => warnings.push({ data, message }),
    error: (data, message) => errors.push({ data, message }),
  };
}

function snapshot(source: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, source);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

function stagingThrough(adapter: PublicationFsAdapter): PublicationFsAdapter {
  const publish = adapter.publish;
  if (publish === undefined) return adapter;
  return {
    ...adapter,
    publish: async (from, to) => {
      if (from.includes('.publication-draft.tmp.')) nativeConfig.publishFile(from, to, false);
      else await publish(from, to);
    },
  };
}

type Step = readonly [operation: string, from: string, to: string];

function kindOf(name: string): string {
  if (name.includes('.publication-stage.')) return 'stage';
  if (name.includes('.publication-capture.')) return 'capture';
  if (name.includes('.publication-draft.')) return 'draft';
  return name;
}

function recording(
  adapter: PublicationFsAdapter,
  target: string,
  steps: Step[],
  present: boolean[] = [],
): PublicationFsAdapter {
  const observe = () => present.push(lstatSync(target, { throwIfNoEntry: false }) !== undefined);
  const exchange = adapter.exchange;
  return {
    ...adapter,
    writeFile: async (path, content, options) => {
      observe();
      await adapter.writeFile(path, content, options);
      observe();
    },
    rename: async (from, to) => {
      observe();
      steps.push(['rename', kindOf(basename(from)), kindOf(basename(to))]);
      await adapter.rename(from, to);
      observe();
    },
    publish: async (from, to) => {
      observe();
      steps.push(['publish', kindOf(basename(from)), kindOf(basename(to))]);
      await adapter.publish?.(from, to);
      observe();
    },
    ...(exchange === undefined
      ? {}
      : {
          exchange: {
            supports: (path, purpose) => exchange.supports(path, purpose),
            swap: async (from, to, purpose) => {
              observe();
              steps.push([`swap:${purpose}`, kindOf(basename(from)), kindOf(basename(to))]);
              const swapped = await exchange.swap(from, to, purpose);
              observe();
              return swapped;
            },
          },
        }),
  };
}

type Interception = (from: string, to: string) => void | Promise<void>;

function intercepting(
  exchange: PublicationExchange,
  hooks: {
    readonly beforePublish?: Interception;
    readonly afterPublish?: Interception;
    readonly beforeRestore?: Interception;
  },
): PublicationExchange {
  return {
    supports: (path, purpose) => exchange.supports(path, purpose),
    swap: async (from, to, purpose) => {
      if (purpose === 'publish') await hooks.beforePublish?.(from, to);
      else await hooks.beforeRestore?.(from, to);
      const swapped = await exchange.swap(from, to, purpose);
      if (purpose === 'publish') await hooks.afterPublish?.(from, to);
      return swapped;
    },
  };
}

class Crash extends Error {
  constructor() {
    super('Synthetic crash');
  }
}

function dying(adapter: PublicationFsAdapter): {
  readonly adapter: PublicationFsAdapter;
  die(): never;
} {
  let dead = false;
  const alive = () => {
    if (dead) throw new Crash();
  };
  const die = (): never => {
    dead = true;
    throw new Crash();
  };
  const exchange = adapter.exchange;
  return {
    die,
    adapter: {
      writeFile: async (path, content, options) => {
        alive();
        await adapter.writeFile(path, content, options);
      },
      rename: async (from, to) => {
        alive();
        await adapter.rename(from, to);
      },
      publish: async (from, to) => {
        alive();
        await adapter.publish?.(from, to);
      },
      ...(exchange === undefined
        ? {}
        : {
            exchange: {
              supports: async (path, purpose) => {
                alive();
                return exchange.supports(path, purpose);
              },
              swap: async (from, to, purpose) => {
                alive();
                return exchange.swap(from, to, purpose);
              },
            },
          }),
    },
  };
}

function inode(path: string): bigint {
  return lstatSync(path, { bigint: true }).ino;
}

describe('Materializer replaces a file through the exchange', () => {
  let folder: string;
  let target: string;
  let custody: CustodyStore;

  const input = (
    content: string,
    seq: number,
    accounted: string | null,
    relPath = 'note.md',
    docKey = key,
  ) => ({
    key: docKey,
    relPath,
    absPath: join(folder, relPath),
    content,
    replicaUpdate: snapshot(content),
    seq,
    accountedBytes: accounted === null ? null : encoder.encode(accounted),
  });

  const artifacts = (kind: 'stage' | 'capture' | 'draft') =>
    readdirSync(folder)
      .filter((name) => name.includes(`.publication-${kind}.`))
      .map((name) => readFileSync(join(folder, name), 'utf8'));

  const leftovers = () => readdirSync(folder).filter((name) => name.includes('.publication-'));

  const materializer = (fsAdapter: PublicationFsAdapter, assertAdmitted?: () => void) =>
    new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough(fsAdapter),
      ...(assertAdmitted === undefined ? {} : { assertAdmitted }),
    });

  const exchanging = (exchange: PublicationExchange = onMacOS()) => ({
    ...daemonFsAdapter,
    exchange,
  });

  beforeEach(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-exchange-')));
    target = join(folder, 'note.md');
    custody = CustodyStore.open(join(folder, 'custody.sqlite'));
    await new Materializer({ boundFolder: folder, custody }).materialize(input(A, 1, null));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test.runIf(swapping)('a replaced file is at its path at every step', async () => {
    const steps: Step[] = [];
    const present: boolean[] = [];
    const result = await materializer(recording(exchanging(), target, steps, present)).materialize(
      input(B, 2, A),
    );
    expect(result).toMatchObject({ kind: 'settled' });
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(steps).toContainEqual(['swap:publish', 'capture', 'note.md']);
    expect(present.length).toBeGreaterThan(0);
    expect(present).not.toContain(false);
    expect(leftovers()).toEqual([]);
    expect(custody.readPublication(key)).toBeNull();
  });

  test.each([
    ['without either export', {}],
    ['without the exchange export', { exchangeSupported: nativeConfig.exchangeSupported }],
  ] as const)(
    'an addon %s replaces in two steps, counted and logged once as unavailable',
    async (_label, addon: NativeExchangeAddon) => {
      const before = await fallbackCounts();
      const log = capturingLog();
      const steps: Step[] = [];
      const adapter = recording(exchanging(onMacOS({ addon, logger: log })), target, steps);
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
        kind: 'settled',
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
      expect(
        steps.filter(([operation, from]) => operation === 'rename' && from === 'note.md'),
      ).toHaveLength(2);
      expect(await countedSince(before)).toEqual({ unavailable: 2 });
      expect(log.warnings).toEqual([
        { data: { reason: 'unavailable' }, message: expect.any(String) },
      ]);
      expect(log.infos).toEqual([]);
      expect(leftovers()).toEqual([]);
    },
  );

  test('a volume that cannot swap replaces in two steps, counted, asked and logged once per volume', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const steps: Step[] = [];
    let exchanged = 0;
    let asked = 0;
    const adapter = recording(
      exchanging(
        onMacOS({
          addon: {
            exchangeSupported: () => {
              asked += 1;
              return false;
            },
            exchangeFiles: () => {
              exchanged += 1;
              return false;
            },
          },
          logger: log,
        }),
      ),
      target,
      steps,
    );
    await materializer(adapter).materialize(input(B, 2, A));
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(exchanged).toBe(0);
    expect(asked).toBe(1);
    expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
    expect(await countedSince(before)).toEqual({ 'unsupported-volume': 2 });
    expect(log.warnings).toEqual([
      { data: { reason: 'unsupported-volume', directory: folder }, message: expect.any(String) },
    ]);
  });

  test('on Linux, where @parcel/watcher misses a swapped file, replaces in two steps, counted and logged once at info', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const steps: Step[] = [];
    const asked: string[] = [];
    const adapter = recording(
      exchanging(
        createNativeExchange({
          platform: 'linux',
          addon: {
            exchangeSupported: (directory) => {
              asked.push(directory);
              return true;
            },
            exchangeFiles: (from) => {
              asked.push(from);
              return true;
            },
          },
          logger: log,
        }),
      ),
      target,
      steps,
    );
    await materializer(adapter).materialize(input(B, 2, A));
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(asked).toEqual([]);
    expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
    expect(
      steps.filter(([operation, from]) => operation === 'rename' && from === 'note.md'),
    ).toHaveLength(2);
    expect(await countedSince(before)).toEqual({ 'unseen-by-watchers': 2 });
    expect(log.infos).toEqual([
      { data: { reason: 'unseen-by-watchers' }, message: expect.any(String) },
    ]);
    expect(log.warnings).toEqual([]);
    expect(leftovers()).toEqual([]);
  });

  test('on macOS the volume decides whether to swap', async () => {
    const asked: string[] = [];
    const exchange = onMacOS({
      addon: {
        exchangeSupported: (directory) => {
          asked.push(directory);
          return false;
        },
        exchangeFiles: () => false,
      },
      logger: capturingLog(),
    });
    expect(await exchange.supports(target, 'publish')).toBe(false);
    expect(asked).toEqual([folder]);
  });

  test('on Windows, which has no exchange, replaces in two steps without asking the volume, counted and logged once at info', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const steps: Step[] = [];
    const asked: string[] = [];
    const adapter = recording(
      exchanging(
        createNativeExchange({
          platform: 'win32',
          addon: {
            exchangeSupported: (directory) => {
              asked.push(directory);
              return true;
            },
            exchangeFiles: (from) => {
              asked.push(from);
              return true;
            },
          },
          logger: log,
        }),
      ),
      target,
      steps,
    );
    await materializer(adapter).materialize(input(B, 2, A));
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(asked).toEqual([]);
    expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
    expect(await countedSince(before)).toEqual({ 'unsupported-platform': 2 });
    expect(log.infos).toEqual([
      { data: { reason: 'unsupported-platform' }, message: expect.any(String) },
    ]);
    expect(log.warnings).toEqual([]);
  });

  test('a capability probe that fails replaces that save in two steps, counted and logged once per directory with its error', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const steps: Step[] = [];
    let asked = 0;
    let exchanged = 0;
    const adapter = recording(
      exchanging(
        onMacOS({
          addon: {
            exchangeSupported: () => {
              asked += 1;
              throw new Error('Operation not supported (os error 45)');
            },
            exchangeFiles: () => {
              exchanged += 1;
              return true;
            },
          },
          logger: log,
        }),
      ),
      target,
      steps,
    );
    expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
      kind: 'settled',
    });
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(asked).toBe(2);
    expect(exchanged).toBe(0);
    expect(steps).toEqual([
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
    ]);
    expect(await countedSince(before)).toEqual({ 'probe-failed': 2 });
    expect(log.warnings).toEqual([
      {
        data: {
          reason: 'probe-failed',
          directory: folder,
          error: 'Operation not supported (os error 45)',
        },
        message: expect.any(String),
      },
    ]);
    expect(leftovers()).toEqual([]);
  });

  test('a directory whose volume cannot be read is not offered the exchange, counted and logged once per directory with its error', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const asked: string[] = [];
    const exchange = onMacOS({
      addon: {
        exchangeSupported: (directory) => {
          asked.push(directory);
          return true;
        },
        exchangeFiles: () => true,
      },
      logger: log,
    });
    for (const name of ['missing', 'missing', 'gone'])
      expect(await exchange.supports(join(folder, name, 'note.md'), 'publish')).toBe(false);
    expect(asked).toEqual([]);
    expect(await countedSince(before)).toEqual({ 'probe-failed': 3 });
    expect(log.warnings).toEqual(
      ['missing', 'gone'].map((name) => ({
        data: {
          reason: 'probe-failed',
          directory: join(folder, name),
          error: expect.stringContaining('ENOENT'),
        },
        message: expect.any(String),
      })),
    );
  });

  test('a capability probe that fails is not held against the volume, which is asked again next time', async () => {
    const before = await fallbackCounts();
    let asked = 0;
    const exchange = onMacOS({
      addon: {
        exchangeSupported: () => {
          asked += 1;
          if (asked === 1) throw new Error('No such file or directory (os error 2)');
          return true;
        },
        exchangeFiles: () => true,
      },
      logger: capturingLog(),
    });
    expect(await exchange.supports(target, 'publish')).toBe(false);
    expect(await exchange.supports(target, 'publish')).toBe(true);
    expect(asked).toBe(2);
    expect(await countedSince(before)).toEqual({ 'probe-failed': 1 });
  });

  test('a refused exchange unparks, replaces in two steps and is not tried again on that volume', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const steps: Step[] = [];
    let exchanged = 0;
    const adapter = recording(
      exchanging(
        onMacOS({
          addon: {
            exchangeSupported: () => true,
            exchangeFiles: () => {
              exchanged += 1;
              return false;
            },
          },
          logger: log,
        }),
      ),
      target,
      steps,
    );
    expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
      kind: 'settled',
    });
    expect(steps).toEqual([
      ['rename', 'stage', 'capture'],
      ['swap:publish', 'capture', 'note.md'],
      ['rename', 'capture', 'stage'],
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
    ]);
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(exchanged).toBe(1);
    expect(await countedSince(before)).toEqual({ refused: 2 });
    expect(log.warnings).toEqual([
      { data: { reason: 'refused', directory: folder }, message: expect.any(String) },
    ]);
    expect(leftovers()).toEqual([]);
  });

  test.runIf(swapping)(
    'an exchange that reports success without swapping is treated as refused',
    async () => {
      const before = await fallbackCounts();
      const log = capturingLog();
      let exchanged = 0;
      const adapter = exchanging(
        onMacOS({
          addon: {
            exchangeSupported: () => true,
            exchangeFiles: () => {
              exchanged += 1;
              return true;
            },
          },
          logger: log,
        }),
      );
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
        kind: 'settled',
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(exchanged).toBe(1);
      expect(await countedSince(before)).toEqual({ refused: 2 });
      expect(log.warnings).toHaveLength(1);
      expect(leftovers()).toEqual([]);
    },
  );

  test.runIf(swapping)(
    'an exchange that replaces the target and loses the displaced file holds, is logged as a loss and is not tried again',
    async () => {
      await new Materializer({ boundFolder: folder, custody }).materialize(
        input(A, 1, null, 'other.md', otherKey),
      );
      const before = await fallbackCounts();
      const log = capturingLog();
      let exchanged = 0;
      const adapter = exchanging(
        onMacOS({
          addon: {
            exchangeSupported: () => true,
            exchangeFiles: (from, to) => {
              exchanged += 1;
              renameSync(from, to);
              return true;
            },
          },
          logger: log,
        }),
      );
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'held',
        reason: 'unaccounted-file',
        local: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(
        await materializer(adapter).materialize(input(B, 2, A, 'other.md', otherKey)),
      ).toMatchObject({ kind: 'settled' });
      expect(readFileSync(join(folder, 'other.md'), 'utf8')).toBe(B);
      expect(exchanged).toBe(1);
      expect(await countedSince(before)).toEqual({ 'lost-displaced-file': 1 });
      expect(log.errors).toEqual([
        {
          data: { reason: 'lost-displaced-file', directory: folder },
          message: expect.stringContaining('lost the file it displaced'),
        },
      ]);
      expect(log.warnings).toEqual([]);
    },
  );

  test.runIf(swapping)(
    'a file renamed over the page during the swap is left to the materializer and the volume keeps the exchange',
    async () => {
      await new Materializer({ boundFolder: folder, custody }).materialize(
        input(A, 1, null, 'other.md', otherKey),
      );
      const before = await fallbackCounts();
      const log = capturingLog();
      const exchanged: string[] = [];
      const adapter = exchanging(
        onMacOS({
          addon: {
            exchangeSupported: nativeConfig.exchangeSupported,
            exchangeFiles: (from, to) => {
              if (exchanged.length === 0) {
                const outside = join(folder, 'outside.tmp');
                writeFileSync(outside, W);
                renameSync(outside, to);
              }
              exchanged.push(basename(to));
              return nativeConfig.exchangeFiles(from, to);
            },
          },
          logger: log,
        }),
      );
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'held',
      });
      expect(readFileSync(target, 'utf8')).toBe(W);
      expect(
        await materializer(adapter).materialize(input(B, 2, A, 'other.md', otherKey)),
      ).toMatchObject({ kind: 'settled' });
      expect(readFileSync(join(folder, 'other.md'), 'utf8')).toBe(B);
      expect(exchanged).toEqual(['note.md', 'note.md', 'other.md']);
      expect(await countedSince(before)).toEqual({});
      expect(log.warnings).toEqual([]);
    },
  );

  test('an exchange adapter that reports a swap it did not make falls back to two steps', async () => {
    const steps: Step[] = [];
    const result = await materializer(
      recording(exchanging({ supports: async () => true, swap: async () => true }), target, steps),
    ).materialize(input(B, 2, A));
    expect(result).toMatchObject({ kind: 'settled' });
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(steps.slice(-3)).toEqual([
      ['rename', 'capture', 'stage'],
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
    ]);
    expect(leftovers()).toEqual([]);
  });

  describe.runIf(swapping)('recovery after a crash', () => {
    const recover = () => materializer(exchanging()).recover(key);

    test('between the park and the swap leaves the original file in place', async () => {
      const original = inode(target);
      const crash = dying(exchanging());
      const outcome = await materializer({
        ...crash.adapter,
        exchange: intercepting(exchanging().exchange, { beforePublish: () => crash.die() }),
      })
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Crash);
      expect(artifacts('capture')).toEqual([B]);
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'untouched' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
      expect(artifacts('capture')).toEqual([]);
    });

    test('a parked file changed in place stays at the capture path and is retained', async () => {
      const crash = dying(exchanging());
      await materializer({
        ...crash.adapter,
        exchange: intercepting(exchanging().exchange, {
          beforePublish: (from) => {
            appendFileSync(from, W);
            crash.die();
          },
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      const held = await recover();
      expect(held).toMatchObject({ kind: 'held', local: encoder.encode(B + W) });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(artifacts('capture')).toEqual([B + W]);
      expect(artifacts('stage')).toEqual([]);
    });

    test('after the swap keeps a write made through the old file', async () => {
      const crash = dying(exchanging());
      await materializer({
        ...crash.adapter,
        exchange: intercepting(exchanging().exchange, {
          afterPublish: (from) => {
            appendFileSync(from, W);
            crash.die();
          },
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(artifacts('capture')).toEqual([A + W]);
      const held = await recover();
      expect(held).toMatchObject({ kind: 'held', local: encoder.encode(A + W) });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B]);
      expect(artifacts('capture')).toEqual([]);
    });

    test('during the swap back finishes it', async () => {
      const crash = dying(exchanging());
      const first = await materializer({
        ...crash.adapter,
        exchange: intercepting(exchanging().exchange, {
          beforePublish: (_from, to) => appendFileSync(to, W),
          beforeRestore: () => crash.die(),
        }),
      }).materialize(input(B, 2, A));
      expect(first).toMatchObject({ kind: 'held', reason: 'unaccounted-file' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(artifacts('capture')).toEqual([A + W]);
      const held = await recover();
      expect(held).toMatchObject({ kind: 'held', local: encoder.encode(A + W) });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B]);
      expect(artifacts('capture')).toEqual([]);
    });

    test('after the swap back moves the candidate back to the stage path', async () => {
      const crash = dying(exchanging());
      let restored = false;
      const swapped = intercepting(exchanging().exchange, {
        beforePublish: (_from, to) => appendFileSync(to, W),
        beforeRestore: () => {
          restored = true;
        },
      });
      await materializer({
        ...crash.adapter,
        rename: async (from, to) => {
          if (restored) crash.die();
          await crash.adapter.rename(from, to);
        },
        exchange: swapped,
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('capture')).toEqual([B]);
      expect(await recover()).toMatchObject({ kind: 'held' });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B]);
      expect(artifacts('capture')).toEqual([]);
    });
  });

  describe.runIf(swapping)('outside writers', () => {
    test('a write to the target after the pre-read is swapped back and held', async () => {
      const result = await materializer(
        exchanging(
          intercepting(onMacOS(), {
            beforePublish: (_from, to) => appendFileSync(to, W),
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'unaccounted-file',
        local: encoder.encode(A + W),
        publishedFile: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B]);
      expect(artifacts('capture')).toEqual([]);
    });

    test.each([
      ['different', 'held', W],
      ['equal', 'settled', A],
    ] as const)(
      'a target recreated with %s bytes before the swap is %s',
      async (_label, kind, bytes) => {
        const result = await materializer(
          exchanging(
            intercepting(onMacOS(), {
              beforePublish: (_from, to) => {
                const replacement = join(folder, 'outside.save');
                writeFileSync(replacement, bytes);
                renameSync(replacement, to);
              },
            }),
          ),
        ).materialize(input(B, 2, A));
        expect(result).toMatchObject({ kind });
        expect(readFileSync(target, 'utf8')).toBe(kind === 'held' ? W : B);
      },
    );

    test('a target deleted before the swap falls back and holds without a local file', async () => {
      const result = await materializer(
        exchanging(intercepting(onMacOS(), { beforePublish: (_from, to) => unlinkSync(to) })),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({ kind: 'held', reason: 'unaccounted-file', local: null });
    });

    test('a refused swap back leaves the candidate published, retains the changed file and logs why', async () => {
      const log = capturingLog();
      const result = await new Materializer({
        boundFolder: folder,
        custody,
        logger: log,
        fsAdapter: stagingThrough(
          exchanging(
            intercepting(onMacOS(), {
              beforePublish: (_from, to) => appendFileSync(to, W),
              beforeRestore: () => {
                throw new Error('Synthetic fence refusal');
              },
            }),
          ),
        ),
      }).materialize(input(B, 2, A));
      expect(result).toMatchObject({ kind: 'held', reason: 'unaccounted-file' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(artifacts('capture')).toEqual([A + W]);
      expect(log.warnings).toEqual([
        {
          data: { relPath: 'note.md', error: 'Synthetic fence refusal' },
          message: expect.any(String),
        },
      ]);
    });
  });

  test.runIf(swapping)(
    'a swap back the volume refuses leaves the candidate published, retains the changed file and logs why',
    async () => {
      const log = capturingLog();
      const native = intercepting(onMacOS(), {
        beforePublish: (_from, to) => appendFileSync(to, W),
      });
      const result = await new Materializer({
        boundFolder: folder,
        custody,
        logger: log,
        fsAdapter: stagingThrough(
          exchanging({
            supports: (path, purpose) => native.supports(path, purpose),
            swap: async (from, to, purpose) =>
              purpose === 'restore' ? false : native.swap(from, to, purpose),
          }),
        ),
      }).materialize(input(B, 2, A));
      expect(result).toMatchObject({ kind: 'held', reason: 'unaccounted-file' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(artifacts('capture')).toEqual([A + W]);
      expect(log.warnings).toEqual([
        {
          data: { relPath: 'note.md' },
          message:
            'Left the candidate on the page because the volume refused to swap the changed file back',
        },
      ]);
    },
  );

  test.runIf(swapping)(
    'an admission refusal after the swap puts the original file back',
    async () => {
      const refusal = new Error('Synthetic path exclusion');
      let denied = false;
      const outcome = await materializer(
        exchanging(
          intercepting(onMacOS(), {
            afterPublish: () => {
              denied = true;
            },
          }),
        ),
        () => {
          if (denied) throw refusal;
        },
      )
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toBe(refusal);
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(artifacts('stage')).toEqual([B]);
      expect(artifacts('capture')).toEqual([]);
    },
  );

  describe.runIf(swapping)('modes', () => {
    test.each([
      ['0640', 0o640],
      ['0755', 0o755],
    ])('the replaced file keeps mode %s', async (_label, mode) => {
      chmodSync(target, mode);
      expect(await materializer(exchanging()).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(lstatSync(target).mode & 0o777).toBe(mode);
    });
  });

  test('the daemon adapter replaces in two steps', async () => {
    const steps: Step[] = [];
    expect(
      await materializer(recording(daemonFsAdapter, target, steps)).materialize(input(B, 2, A)),
    ).toMatchObject({ kind: 'settled' });
    expect(steps).toEqual([
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
    ]);
  });

  test.runIf(process.platform === 'win32')(
    'Windows replaces in two steps, counted as a platform without the exchange',
    async () => {
      const before = await fallbackCounts();
      const steps: Step[] = [];
      const exchange = createNativeExchange({ logger: capturingLog() });
      expect(await exchange.supports(target, 'publish')).toBe(false);
      expect(
        await materializer(recording(exchanging(exchange), target, steps)).materialize(
          input(B, 2, A),
        ),
      ).toMatchObject({ kind: 'settled' });
      expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
      expect(await countedSince(before)).toEqual({ 'unsupported-platform': 2 });
    },
  );

  test('a new file is created without an exchange', async () => {
    const steps: Step[] = [];
    expect(
      await materializer(recording(exchanging(), join(folder, 'new.md'), steps)).materialize(
        input(B, 1, null, 'new.md', otherKey),
      ),
    ).toMatchObject({ kind: 'settled' });
    expect(readFileSync(join(folder, 'new.md'), 'utf8')).toBe(B);
    expect(steps.filter(([operation]) => operation.startsWith('swap'))).toEqual([]);
  });
});
