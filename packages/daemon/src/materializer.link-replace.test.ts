import {
  appendFileSync,
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { unlink as nodeUnlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import * as nativeConfig from '@inkeep/openknowledge-native-config';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { CustodyStore, type DocKey } from './custody-store.ts';
import {
  daemonFsAdapter,
  Materializer,
  type PublicationFsAdapter,
  type PublicationLinkReplace,
} from './materializer.ts';
import { installMetricsRig, type MetricsRig } from './metric-points.test-helper.ts';
import { readPublicationFile } from './publication.ts';
import { createNativeExchange } from './publication-exchange.ts';
import { createLinkReplace, type LinkReplaceOptions } from './publication-link-replace.ts';

const key: DocKey = { workspaceId: 'link-workspace', docId: 'link-document' };
const otherKey: DocKey = { workspaceId: 'link-workspace', docId: 'link-other' };
const A = 'AAAA\n';
const B = 'BBBB\n';
const C = 'CCCC\n';
const D = 'DDDD\n';
const W = 'WWWW\n';
const encoder = new TextEncoder();
const posix = process.platform !== 'win32';

const FALLBACKS = 'ok.daemon.publication_link_fallbacks_total';
const EXCHANGE_FALLBACKS = 'ok.daemon.publication_exchange_fallbacks_total';

let rig: MetricsRig;

beforeAll(async () => {
  rig = await installMetricsRig();
});

afterAll(async () => {
  await rig.dispose();
});

async function fallbackCounts(metric = FALLBACKS): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const point of await rig.points(metric)) {
    const reason = String(point.attributes.reason);
    counts[reason] = (counts[reason] ?? 0) + point.value;
  }
  return counts;
}

async function countedSince(
  before: Record<string, number>,
  metric = FALLBACKS,
): Promise<Record<string, number>> {
  const counted: Record<string, number> = {};
  for (const [reason, count] of Object.entries(await fallbackCounts(metric))) {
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
  readonly warnings: LogRecord[];
  warn(data: object, message: string): void;
} {
  const warnings: LogRecord[] = [];
  return { warnings, warn: (data, message) => warnings.push({ data, message }) };
}

function failure(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: synthetic link refusal`), { code });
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

type Interception = (from: string, to: string) => void | Promise<void>;

function intercepting(
  linkReplace: PublicationLinkReplace,
  hooks: {
    readonly beforeLink?: Interception;
    readonly afterLink?: Interception;
    readonly beforeReplace?: Interception;
    readonly afterReplace?: Interception;
  },
): PublicationLinkReplace {
  return {
    supports: (target, purpose) => linkReplace.supports(target, purpose),
    link: async (target, capture, displaced) => {
      await hooks.beforeLink?.(target, capture);
      const linked = await linkReplace.link(target, capture, displaced);
      await hooks.afterLink?.(target, capture);
      return linked;
    },
    replace: async (stage, target, displaced, beforeRename) => {
      await hooks.beforeReplace?.(stage, target);
      const replaced = await linkReplace.replace(stage, target, displaced, beforeRename);
      await hooks.afterReplace?.(stage, target);
      return replaced;
    },
  };
}

function recording(
  adapter: PublicationFsAdapter,
  target: string,
  steps: Step[],
  present: boolean[] = [],
): PublicationFsAdapter {
  const observe = () => present.push(lstatSync(target, { throwIfNoEntry: false }) !== undefined);
  const linkReplace = adapter.linkReplace;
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
    ...(linkReplace === undefined
      ? {}
      : {
          linkReplace: {
            supports: (path, purpose) => linkReplace.supports(path, purpose),
            link: async (from, to, displaced) => {
              observe();
              steps.push(['link', kindOf(basename(from)), kindOf(basename(to))]);
              const linked = await linkReplace.link(from, to, displaced);
              observe();
              return linked;
            },
            replace: async (from, to, displaced, beforeRename) => {
              observe();
              steps.push(['replace', kindOf(basename(from)), kindOf(basename(to))]);
              const replaced = await linkReplace.replace(from, to, displaced, beforeRename);
              observe();
              return replaced;
            },
          },
        }),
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
  const linkReplace = adapter.linkReplace;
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
      unlink: async (path, ownedPair) => {
        alive();
        if (adapter.unlink) await adapter.unlink(path, ownedPair);
        else await nodeUnlink(path);
      },
      sync: async (path) => {
        alive();
        if (adapter.sync) await adapter.sync(path);
        else nativeConfig.syncFileAndParents(path);
      },
      ...(linkReplace === undefined
        ? {}
        : {
            linkReplace: {
              supports: async (path, purpose) => {
                alive();
                return linkReplace.supports(path, purpose);
              },
              link: async (target, capture, displaced) => {
                alive();
                return linkReplace.link(target, capture, displaced);
              },
              replace: async (stage, target, displaced, beforeRename) => {
                alive();
                return linkReplace.replace(stage, target, displaced, beforeRename);
              },
            },
          }),
    },
  };
}

function inode(path: string): bigint {
  return lstatSync(path, { bigint: true }).ino;
}

function links(path: string): bigint {
  return lstatSync(path, { bigint: true }).nlink;
}

describe('Materializer replaces a file through a hard link and one rename', () => {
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

  const stagePath = () => {
    const name = leftovers().find((entry) => entry.includes('.publication-stage.'));
    if (name === undefined) throw new Error('Expected a stage file');
    return join(folder, name);
  };

  const capturedVersions = () => {
    const db = new DatabaseSync(join(folder, 'custody.sqlite'));
    try {
      return db
        .prepare('SELECT bytes FROM recovery_version WHERE workspace_id = ? AND doc_id = ?')
        .all(key.workspaceId, key.docId)
        .map((row) => {
          if (!(row.bytes instanceof Uint8Array)) throw new Error('Expected captured bytes');
          return Buffer.from(row.bytes).toString('utf8');
        });
    } finally {
      db.close();
    }
  };

  const materializer = (fsAdapter: PublicationFsAdapter, assertAdmitted?: () => void) =>
    new Materializer({
      boundFolder: folder,
      custody,
      fsAdapter: stagingThrough(fsAdapter),
      ...(assertAdmitted === undefined ? {} : { assertAdmitted }),
    });

  const linking = (
    linkReplace: PublicationLinkReplace = createLinkReplace({ logger: capturingLog() }),
  ): PublicationFsAdapter => ({ ...daemonFsAdapter, linkReplace });

  const refusing = (options: LinkReplaceOptions & { readonly codes: string[] }) => {
    const attempts: string[] = [];
    const linkReplace = createLinkReplace({
      ...options,
      link: async (existing, newPath) => {
        attempts.push(basename(existing));
        const code = options.codes.shift();
        if (code !== undefined) throw failure(code);
        linkSync(existing, newPath);
      },
    });
    return { attempts, linkReplace };
  };

  const refusingReplace = () =>
    createLinkReplace({
      logger: capturingLog(),
      rename: async () => {
        throw failure('EBUSY');
      },
    });

  beforeEach(async () => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-replace-')));
    target = join(folder, 'note.md');
    custody = CustodyStore.open(join(folder, 'custody.sqlite'));
    await new Materializer({ boundFolder: folder, custody }).materialize(input(A, 1, null));
  });

  afterEach(() => {
    custody.close();
    rmSync(folder, { recursive: true, force: true });
  });

  test('a replaced file is at its path at every step', async () => {
    const steps: Step[] = [];
    const present: boolean[] = [];
    const result = await materializer(recording(linking(), target, steps, present)).materialize(
      input(B, 2, A),
    );
    expect(result).toMatchObject({ kind: 'settled' });
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(links(target)).toBe(1n);
    expect(steps).toEqual([
      ['link', 'note.md', 'capture'],
      ['replace', 'stage', 'note.md'],
    ]);
    expect(present.length).toBeGreaterThan(0);
    expect(present).not.toContain(false);
    expect(leftovers()).toEqual([]);
    expect(custody.readPublication(key)).toBeNull();
  });

  test('the page is the only other name of the capture until it is replaced', async () => {
    const original = inode(target);
    const seen: { capture: bigint; page: bigint; links: bigint }[] = [];
    await materializer(
      linking(
        intercepting(createLinkReplace({ logger: capturingLog() }), {
          beforeReplace: () => {
            const [capture] = readdirSync(folder).filter((name) =>
              name.includes('.publication-capture.'),
            );
            if (capture === undefined) throw new Error('No capture before the replacement');
            seen.push({
              capture: inode(join(folder, capture)),
              page: inode(target),
              links: links(target),
            });
          },
        }),
      ),
    ).materialize(input(B, 2, A));
    expect(seen).toEqual([{ capture: original, page: original, links: 2n }]);
    expect(readFileSync(target, 'utf8')).toBe(B);
  });

  test.each([
    ['EOPNOTSUPP', 'linux'],
    ['ENOTSUP', 'darwin'],
    ['ENOSYS', 'linux'],
    ['EISDIR', 'win32'],
    ['ENOTSUP', 'win32'],
  ] as const)(
    'a volume that refuses hard links with %s on %s replaces in two steps, counted, logged once and not tried again',
    async (code, platform) => {
      const before = await fallbackCounts();
      const log = capturingLog();
      const { attempts, linkReplace } = refusing({ codes: [code], logger: log, platform });
      const steps: Step[] = [];
      const adapter = recording(linking(linkReplace), target, steps);
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(steps).toEqual([
        ['link', 'note.md', 'capture'],
        ['rename', 'note.md', 'capture'],
        ['publish', 'stage', 'note.md'],
      ]);
      expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
        kind: 'settled',
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(attempts).toEqual(['note.md']);
      expect(await countedSince(before)).toEqual({ 'no-hard-links': 2 });
      expect(log.warnings).toEqual([
        {
          data: {
            reason: 'no-hard-links',
            directory: folder,
            error: expect.stringContaining(code),
          },
          message: expect.any(String),
        },
      ]);
      expect(leftovers()).toEqual([]);
    },
  );

  test.each([
    ['EMLINK', 'linux'],
    ['EPERM', 'linux'],
    ['EPERM', 'darwin'],
    ['EPERM', 'win32'],
    ['EBUSY', 'win32'],
  ] as const)(
    'a link refused with %s on %s replaces that save in two steps and is tried again on the next',
    async (code, platform) => {
      const before = await fallbackCounts();
      const log = capturingLog();
      const { attempts, linkReplace } = refusing({ codes: [code], logger: log, platform });
      const steps: Step[] = [];
      const adapter = recording(linking(linkReplace), target, steps);
      expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
        kind: 'settled',
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(attempts).toEqual(['note.md', 'note.md']);
      expect(steps).toEqual([
        ['link', 'note.md', 'capture'],
        ['rename', 'note.md', 'capture'],
        ['publish', 'stage', 'note.md'],
        ['link', 'note.md', 'capture'],
        ['replace', 'stage', 'note.md'],
      ]);
      expect(await countedSince(before)).toEqual({ 'link-failed': 1 });
      expect(log.warnings).toEqual([
        {
          data: { reason: 'link-failed', directory: folder, error: expect.stringContaining(code) },
          message: expect.any(String),
        },
      ]);
    },
  );

  test('a page whose replacement is refused is replaced in two steps in the same save and linked on the next', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    let refuse = true;
    const linkReplace = createLinkReplace({
      logger: log,
      rename: async (from, to) => {
        if (refuse) {
          refuse = false;
          throw failure('EPERM');
        }
        nativeConfig.publishFile(from, to, true);
      },
    });
    const steps: Step[] = [];
    const adapter = recording(linking(linkReplace), target, steps);
    expect(await materializer(adapter).materialize(input(B, 2, A))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(B);
    expect(links(target)).toBe(1n);
    expect(await materializer(adapter).materialize(input(C, 3, B))).toMatchObject({
      kind: 'settled',
    });
    expect(readFileSync(target, 'utf8')).toBe(C);
    expect(steps).toEqual([
      ['link', 'note.md', 'capture'],
      ['replace', 'stage', 'note.md'],
      ['rename', 'note.md', 'capture'],
      ['publish', 'stage', 'note.md'],
      ['link', 'note.md', 'capture'],
      ['replace', 'stage', 'note.md'],
    ]);
    expect(await countedSince(before)).toEqual({ 'replace-refused': 1 });
    expect(log.warnings).toEqual([
      {
        data: {
          reason: 'replace-refused',
          directory: folder,
          error: expect.stringContaining('EPERM'),
        },
        message: expect.any(String),
      },
    ]);
    expect(leftovers()).toEqual([]);
  });

  test('the replacement checks the fence after syncing the stage and before the rename', async () => {
    const calls: string[] = [];
    const linkReplace = createLinkReplace({
      logger: capturingLog(),
      sync: async () => {
        calls.push('sync');
      },
      rename: async (from, to) => {
        calls.push('rename');
        nativeConfig.publishFile(from, to, true);
      },
    });
    const page = lstatSync(target, { bigint: true });
    const displaced = {
      publicationId: 'fence-check',
      source: 'capture' as const,
      destinationPath: target,
      fileIdentity: `${page.dev}:${page.ino}`,
    };
    const stage = join(folder, 'fenced.stage');
    writeFileSync(stage, B);
    const fenced = new Error('Synthetic Git transition');
    await expect(
      linkReplace.replace(stage, target, displaced, () => {
        calls.push('fence');
        throw fenced;
      }),
    ).rejects.toBe(fenced);
    expect(calls).toEqual(['sync', 'fence']);
    expect(readFileSync(target, 'utf8')).toBe(A);
    expect(
      await linkReplace.replace(stage, target, displaced, () => {
        calls.push('fence');
      }),
    ).toBe(true);
    expect(calls).toEqual(['sync', 'fence', 'sync', 'fence', 'rename']);
    expect(readFileSync(target, 'utf8')).toBe(B);
  });

  test.each([
    ['win32', false],
    ['linux', true],
    ['darwin', true],
  ] as const)('a read-only page on %s is offered the link: %s', async (platform, offered) => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const linkReplace = createLinkReplace({ logger: log, platform });
    chmodSync(target, 0o444);
    try {
      expect(await linkReplace.supports(target, 'publish')).toBe(offered);
    } finally {
      chmodSync(target, 0o644);
    }
    expect(await linkReplace.supports(target, 'publish')).toBe(true);
    expect(await countedSince(before)).toEqual(offered ? {} : { 'read-only-page': 1 });
    expect(log.warnings).toEqual(
      offered
        ? []
        : [
            {
              data: {
                reason: 'read-only-page',
                directory: folder,
                error: expect.stringContaining('read-only'),
              },
              message: expect.any(String),
            },
          ],
    );
  });

  test('a read-only page on win32 leaves the warning for a refused rename in its directory', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const linkReplace = createLinkReplace({
      logger: log,
      platform: 'win32',
      sync: async () => undefined,
      rename: async () => {
        throw failure('EBUSY');
      },
    });
    chmodSync(target, 0o444);
    try {
      expect(await linkReplace.supports(target, 'publish')).toBe(false);
    } finally {
      chmodSync(target, 0o644);
    }
    const page = lstatSync(target, { bigint: true });
    const stage = join(folder, 'refused.stage');
    writeFileSync(stage, B);
    expect(
      await linkReplace.replace(stage, target, {
        publicationId: 'refused-rename',
        source: 'capture',
        destinationPath: target,
        fileIdentity: `${page.dev}:${page.ino}`,
      }),
    ).toBe(false);
    expect(await countedSince(before)).toEqual({ 'read-only-page': 1, 'replace-refused': 1 });
    expect(log.warnings.map((warning) => warning.data)).toEqual([
      { reason: 'read-only-page', directory: folder, error: expect.stringContaining('read-only') },
      { reason: 'replace-refused', directory: folder, error: expect.stringContaining('EBUSY') },
    ]);
  });

  test.runIf(posix)(
    'a page whose attributes cannot be read on win32 is not offered the link and the save goes on',
    async () => {
      const before = await fallbackCounts();
      const log = capturingLog();
      const linkReplace = createLinkReplace({ logger: log, platform: 'win32' });
      const unreadable = join(target, 'note.md');
      expect(await linkReplace.supports(unreadable, 'publish')).toBe(false);
      expect(await countedSince(before)).toEqual({ 'probe-failed': 1 });
      expect(log.warnings.map((warning) => warning.data)).toEqual([
        { reason: 'probe-failed', directory: target, error: expect.stringContaining('ENOTDIR') },
      ]);
    },
  );

  test('a directory whose volume cannot be read is not offered the link, counted and logged once per directory', async () => {
    const before = await fallbackCounts();
    const log = capturingLog();
    const linkReplace = createLinkReplace({ logger: log });
    const missing = join(folder, 'missing', 'note.md');
    expect(await linkReplace.supports(missing, 'publish')).toBe(false);
    expect(await linkReplace.supports(missing, 'publish')).toBe(false);
    expect(await linkReplace.supports(target, 'publish')).toBe(true);
    expect(await countedSince(before)).toEqual({ 'probe-failed': 2 });
    expect(log.warnings).toEqual([
      {
        data: {
          reason: 'probe-failed',
          directory: join(folder, 'missing'),
          error: expect.stringContaining('ENOENT'),
        },
        message: expect.any(String),
      },
    ]);
  });

  test('a link that fails after creating the capture is not retried in two steps', async () => {
    const linkReplace = createLinkReplace({
      logger: capturingLog(),
      link: async (existing, newPath) => {
        linkSync(existing, newPath);
        throw failure('EIO');
      },
    });
    const outcome = await materializer(linking(linkReplace))
      .materialize(input(B, 2, A))
      .catch((error: unknown) => error);
    expect(outcome).toMatchObject({ code: 'EIO' });
    expect(await materializer(linking()).recover(key)).toMatchObject({
      kind: 'recovered',
      state: 'untouched',
    });
    expect(readFileSync(target, 'utf8')).toBe(A);
    expect(links(target)).toBe(1n);
    expect(artifacts('capture')).toEqual([]);
  });

  describe('recovery after a crash', () => {
    const recover = () => materializer(linking()).recover(key);

    test('before the link leaves the original file in place', async () => {
      const original = inode(target);
      const crash = dying(linking());
      const outcome = await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeLink: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Crash);
      expect(custody.readPublication(key)).toMatchObject({
        phase: 'prepared',
        displacedIdentity: expect.any(String),
      });
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'untouched' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
      expect(artifacts('capture')).toEqual([]);
    });

    test('after the link drops the second name and leaves the original file in place', async () => {
      const original = inode(target);
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          afterLink: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(links(target)).toBe(2n);
      expect(custody.readPublication(key)).toMatchObject({ phase: 'prepared' });
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'untouched' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('after the link keeps a write made in place on the page and holds it', async () => {
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          afterLink: (page) => {
            appendFileSync(page, W);
            crash.die();
          },
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(await recover()).toMatchObject({
        kind: 'held',
        reason: 'unaccounted-file',
        local: encoder.encode(A + W),
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
    });

    test('before the replace leaves the original file in place', async () => {
      const original = inode(target);
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(custody.readPublication(key)).toMatchObject({ phase: 'captured' });
      expect(links(target)).toBe(2n);
      expect(artifacts('capture')).toEqual([A]);
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'untouched' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('after the replace finds the candidate published', async () => {
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          afterReplace: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'published' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(artifacts('capture')).toEqual([A]);
    });

    test('after the replace puts back a write made in place before it', async () => {
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: (_from, page) => appendFileSync(page, W),
          afterReplace: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(await recover()).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('while a write is put back drops the candidate second name and puts the write back', async () => {
      const crash = dying(linking());
      let linksMade = 0;
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: (_from, page) => {
            if (linksMade === 1) appendFileSync(page, W);
          },
          afterLink: () => {
            linksMade++;
            if (linksMade === 2) crash.die();
          },
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(linksMade).toBe(2);
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(links(target)).toBe(2n);
      expect(await recover()).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('after a put-back moves a write made on the candidate to the capture name', async () => {
      const crash = dying(linking());
      const writes = [W, C];
      let replacements = 0;
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: (_from, page) => {
            const write = writes.shift();
            if (write !== undefined) appendFileSync(page, write);
          },
          afterReplace: () => {
            replacements++;
            if (replacements === 2) crash.die();
          },
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(replacements).toBe(2);
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B + C]);
      expect(artifacts('capture')).toEqual([]);
      expect(await recover()).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(B + C),
        publishedFile: null,
        retainedPath: expect.stringContaining('.publication-capture.'),
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('capture')).toEqual([B + C]);
      expect(artifacts('stage')).toEqual([]);
    });

    test('after the replace puts a write back by link where the volume has no exchange, counting no fallback', async () => {
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: (_from, page) => appendFileSync(page, W),
          afterReplace: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      expect(readFileSync(target, 'utf8')).toBe(B);
      const reports: string[] = [];
      const report = (_data: object, message: string) => {
        reports.push(message);
      };
      const native = createNativeExchange({
        platform: 'linux',
        logger: { info: report, warn: report, error: report },
      });
      const purposes: string[] = [];
      let swaps = 0;
      const exchangesBefore = await fallbackCounts(EXCHANGE_FALLBACKS);
      const linksBefore = await fallbackCounts();
      const recovered = await materializer({
        ...linking(),
        exchange: {
          supports: async (path, purpose) => {
            purposes.push(purpose);
            return native.supports(path, purpose);
          },
          swap: async (from, to, purpose) => {
            swaps++;
            return native.swap(from, to, purpose);
          },
        },
      }).recover(key);
      expect(recovered).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(purposes).toEqual(['restore']);
      expect(swaps).toBe(0);
      expect(reports).toEqual([]);
      expect(await countedSince(exchangesBefore, EXCHANGE_FALLBACKS)).toEqual({});
      expect(await countedSince(linksBefore)).toEqual({});
    });

    test('after the replace leaves a write at the capture name and logs why when the link refuses to put it back', async () => {
      const crash = dying(linking());
      await materializer({
        ...crash.adapter,
        linkReplace: intercepting(linking().linkReplace as PublicationLinkReplace, {
          beforeReplace: (_from, page) => appendFileSync(page, W),
          afterReplace: () => crash.die(),
        }),
      })
        .materialize(input(B, 2, A))
        .catch(() => undefined);
      chmodSync(target, 0o444);
      const log = capturingLog();
      const linkLog = capturingLog();
      const before = await fallbackCounts();
      const recovered = await new Materializer({
        boundFolder: folder,
        custody,
        logger: log,
        fsAdapter: stagingThrough(
          linking(createLinkReplace({ platform: 'win32', logger: linkLog })),
        ),
      }).recover(key);
      expect(recovered).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: { bytes: encoder.encode(B) },
        retainedPath: expect.stringContaining('.publication-capture.'),
      });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(artifacts('capture')).toEqual([A + W]);
      expect(log.warnings).toEqual([
        {
          data: { relPath: 'note.md', error: 'Windows does not rename over a read-only file' },
          message:
            'Left the candidate on the page because neither a swap nor a link could put the changed file back',
        },
      ]);
      expect(linkLog.warnings).toEqual([]);
      expect(await countedSince(before)).toEqual({});
    });

    test('after a refused replacement and before its two steps leaves the original file in place', async () => {
      const original = inode(target);
      const crash = dying(linking(refusingReplace()));
      const outcome = await materializer({ ...crash.adapter, rename: async () => crash.die() })
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Crash);
      expect(custody.readPublication(key)).toMatchObject({ phase: 'captured' });
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'untouched' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
    });

    test('in the middle of the two steps after a refused replacement restores the original file', async () => {
      const crash = dying(linking(refusingReplace()));
      const outcome = await materializer({ ...crash.adapter, publish: async () => crash.die() })
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toBeInstanceOf(Crash);
      expect(lstatSync(target, { throwIfNoEntry: false })).toBeUndefined();
      expect(artifacts('capture')).toEqual([A]);
      expect(await recover()).toMatchObject({ kind: 'recovered', state: 'restored' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(artifacts('capture')).toEqual([]);
    });
  });

  describe('outside writers', () => {
    test('a write in place before the link is held as unaccounted and left on the page', async () => {
      const original = inode(target);
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            beforeLink: (page) => appendFileSync(page, W),
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'unaccounted-file',
        local: encoder.encode(A + W),
        publishedFile: null,
        retainedPath: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(inode(target)).toBe(original);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
    });

    test.each([
      ['different', 'held', W],
      ['equal', 'settled', A],
    ] as const)(
      'a page recreated with %s bytes before the link is not linked and is %s',
      async (_label, kind, bytes) => {
        const before = await fallbackCounts();
        const result = await materializer(
          linking(
            intercepting(createLinkReplace({ logger: capturingLog() }), {
              beforeLink: (page) => {
                const replacement = join(folder, 'outside.save');
                writeFileSync(replacement, bytes);
                renameSync(replacement, page);
              },
            }),
          ),
        ).materialize(input(B, 2, A));
        expect(result).toMatchObject({ kind });
        expect(readFileSync(target, 'utf8')).toBe(kind === 'held' ? W : B);
        expect(links(target)).toBe(1n);
        expect(artifacts('capture')).toEqual([]);
        expect(await countedSince(before)).toEqual({ 'link-failed': 1 });
      },
    );

    test.runIf(posix)(
      'a symbolic link swapped in for the page before the link gives its target no second name',
      async () => {
        const before = await fallbackCounts();
        const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), 'ok-link-elsewhere-')));
        try {
          const outside = join(elsewhere, 'outside.md');
          writeFileSync(outside, W);
          await materializer(
            linking(
              intercepting(createLinkReplace({ logger: capturingLog() }), {
                beforeLink: (page) => {
                  unlinkSync(page);
                  symlinkSync(outside, page);
                },
              }),
            ),
          )
            .materialize(input(B, 2, A))
            .catch(() => undefined);
          expect(links(outside)).toBe(1n);
          expect(readFileSync(outside, 'utf8')).toBe(W);
          expect(await countedSince(before)).toEqual({ 'link-failed': 1 });
        } finally {
          rmSync(elsewhere, { recursive: true, force: true });
        }
      },
    );

    test('a write in place after the link is put back on the page and held', async () => {
      const writes = [W];
      const steps: Step[] = [];
      const present: boolean[] = [];
      const result = await materializer(
        recording(
          linking(
            intercepting(createLinkReplace({ logger: capturingLog() }), {
              beforeReplace: (_from, page) => {
                const write = writes.shift();
                if (write !== undefined) appendFileSync(page, write);
              },
            }),
          ),
          target,
          steps,
          present,
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
        retainedPath: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(artifacts('stage')).toEqual([B]);
      expect(steps).toEqual([
        ['link', 'note.md', 'capture'],
        ['replace', 'stage', 'note.md'],
        ['link', 'note.md', 'stage'],
        ['replace', 'capture', 'note.md'],
      ]);
      expect(present).not.toContain(false);
    });

    test('a write in place on the candidate while an earlier write is put back is kept at the capture name', async () => {
      const writes = [W, C];
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            beforeReplace: (_from, page) => {
              const write = writes.shift();
              if (write !== undefined) appendFileSync(page, write);
            },
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(writes).toEqual([]);
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
        retainedPath: expect.stringContaining('.publication-capture.'),
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([B + C]);
      expect(artifacts('stage')).toEqual([]);
    });

    test('a refused put-back leaves the candidate on the page, the write at the capture name, and logs why without counting a fallback', async () => {
      const before = await fallbackCounts();
      const log = capturingLog();
      const writes = [W];
      let renames = 0;
      const result = await new Materializer({
        boundFolder: folder,
        custody,
        logger: log,
        fsAdapter: stagingThrough(
          linking(
            intercepting(
              createLinkReplace({
                logger: capturingLog(),
                rename: async (from, to) => {
                  renames++;
                  if (renames === 2) throw failure('EBUSY');
                  nativeConfig.publishFile(from, to, true);
                },
              }),
              {
                beforeReplace: (_from, page) => {
                  const write = writes.shift();
                  if (write !== undefined) appendFileSync(page, write);
                },
              },
            ),
          ),
        ),
      }).materialize(input(B, 2, A));
      expect(renames).toBe(2);
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: { bytes: encoder.encode(B) },
        retainedPath: expect.stringContaining('.publication-capture.'),
      });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([A + W]);
      expect(artifacts('stage')).toEqual([]);
      expect(await countedSince(before)).toEqual({});
      expect(log.warnings).toEqual([
        {
          data: { relPath: 'note.md', error: 'EBUSY: synthetic link refusal' },
          message: 'Left the candidate on the page because putting the changed file back failed',
        },
      ]);
    });

    test('a write on the candidate that cannot be moved to the capture name is kept in recovery history until retirement', async () => {
      const writes = [W, C];
      const adapter = linking(
        intercepting(createLinkReplace({ logger: capturingLog() }), {
          beforeReplace: (_from, page) => {
            const write = writes.shift();
            if (write !== undefined) appendFileSync(page, write);
          },
        }),
      );
      const result = await materializer({
        ...adapter,
        rename: async (from, to) => {
          if (from.includes('.publication-stage.') && to.includes('.publication-capture.'))
            throw failure('EACCES');
          await adapter.rename(from, to);
        },
      }).materialize(input(B, 2, A));
      expect(writes).toEqual([]);
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
        retainedPath: null,
      });
      expect(readFileSync(target, 'utf8')).toBe(A + W);
      expect(artifacts('stage')).toEqual([B + C]);
      expect(artifacts('capture')).toEqual([]);
      expect(capturedVersions()).toContain(B + C);
      appendFileSync(stagePath(), D);
      if (result.kind !== 'held') throw new Error('Expected a held publication');
      expect(
        await materializer(linking()).retirePublication(key, {
          publicationId: result.publicationId,
          versions: [encoder.encode(A + W)],
          destination: await readPublicationFile(target),
        }),
      ).toBeNull();
      expect(capturedVersions()).toContain(B + C + D);
      expect(leftovers()).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe(A + W);
    });

    test('a page renamed over while an earlier write is put back keeps the new page and the earlier write', async () => {
      let replacements = 0;
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            beforeReplace: (_from, page) => {
              replacements++;
              if (replacements === 1) appendFileSync(page, W);
              if (replacements === 2) {
                const replacement = join(folder, 'outside.save');
                writeFileSync(replacement, C);
                renameSync(replacement, page);
              }
            },
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(replacements).toBe(2);
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'retained-file-changed',
        local: encoder.encode(A + W),
        publishedFile: null,
        retainedPath: expect.stringContaining('.publication-capture.'),
      });
      expect(readFileSync(target, 'utf8')).toBe(C);
      expect(artifacts('capture')).toEqual([A + W]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('a file renamed over the page after the link is not replaced and is held', async () => {
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            beforeReplace: (_stage, page) => {
              const replacement = join(folder, 'outside.save');
              writeFileSync(replacement, W);
              renameSync(replacement, page);
            },
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({
        kind: 'held',
        reason: 'destination-recreated',
        local: encoder.encode(W),
      });
      expect(readFileSync(target, 'utf8')).toBe(W);
      expect(artifacts('capture')).toEqual([A]);
      expect(artifacts('stage')).toEqual([B]);
    });

    test('a page deleted after its replacement was checked is published in its place', async () => {
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            beforeReplace: (_stage, page) => unlinkSync(page),
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({ kind: 'settled' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(links(target)).toBe(1n);
      expect(leftovers()).toEqual([]);
    });

    test('a page deleted after the link is published in its place, as in two steps', async () => {
      const result = await materializer(
        linking(
          intercepting(createLinkReplace({ logger: capturingLog() }), {
            afterLink: (page) => unlinkSync(page),
          }),
        ),
      ).materialize(input(B, 2, A));
      expect(result).toMatchObject({ kind: 'settled' });
      expect(readFileSync(target, 'utf8')).toBe(B);
      expect(links(target)).toBe(1n);
      expect(leftovers()).toEqual([]);
    });

    test('a page that refuses both the replacement and the two steps is left untouched with no second name', async () => {
      const original = inode(target);
      const outcome = await materializer({
        ...linking(refusingReplace()),
        rename: async () => {
          throw failure('EBUSY');
        },
      })
        .materialize(input(B, 2, A))
        .catch((error: unknown) => error);
      expect(outcome).toMatchObject({ code: 'EBUSY' });
      expect(readFileSync(target, 'utf8')).toBe(A);
      expect(inode(target)).toBe(original);
      expect(links(target)).toBe(1n);
      expect(artifacts('capture')).toEqual([]);
      expect(await materializer(linking()).recover(key)).toMatchObject({
        kind: 'recovered',
        state: 'untouched',
      });
    });
  });

  test('a failed removal of the second name keeps the error that failed the save', async () => {
    const original = inode(target);
    const refusal = new Error('Synthetic refusal before the replacement');
    const outcome = await materializer({
      ...linking(
        intercepting(createLinkReplace({ logger: capturingLog() }), {
          beforeReplace: () => {
            throw refusal;
          },
        }),
      ),
      unlink: async () => {
        throw failure('EACCES');
      },
    })
      .materialize(input(B, 2, A))
      .catch((error: unknown) => error);
    expect(outcome).toBe(refusal);
    expect(links(target)).toBe(2n);
    expect(await materializer(linking()).recover(key)).toMatchObject({
      kind: 'recovered',
      state: 'untouched',
    });
    expect(readFileSync(target, 'utf8')).toBe(A);
    expect(inode(target)).toBe(original);
    expect(links(target)).toBe(1n);
    expect(artifacts('capture')).toEqual([]);
  });

  test('an admission refusal between the link and the replace leaves the page untouched and drops the second name', async () => {
    const original = inode(target);
    const refusal = new Error('Synthetic path exclusion');
    let denied = false;
    const outcome = await materializer(
      linking(
        intercepting(createLinkReplace({ logger: capturingLog() }), {
          afterLink: () => {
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
    expect(inode(target)).toBe(original);
    expect(links(target)).toBe(1n);
    expect(artifacts('capture')).toEqual([]);
    expect(artifacts('stage')).toEqual([B]);
  });

  describe.runIf(posix)('modes', () => {
    test.each([
      ['0640', 0o640],
      ['0755', 0o755],
    ])('the replaced file keeps mode %s', async (_label, mode) => {
      chmodSync(target, mode);
      expect(await materializer(linking()).materialize(input(B, 2, A))).toMatchObject({
        kind: 'settled',
      });
      expect(lstatSync(target).mode & 0o777).toBe(mode);
    });
  });

  test('a new file is created without a link', async () => {
    const steps: Step[] = [];
    expect(
      await materializer(recording(linking(), join(folder, 'new.md'), steps)).materialize(
        input(B, 1, null, 'new.md', otherKey),
      ),
    ).toMatchObject({ kind: 'settled' });
    expect(readFileSync(join(folder, 'new.md'), 'utf8')).toBe(B);
    expect(steps.filter(([operation]) => operation === 'link' || operation === 'replace')).toEqual(
      [],
    );
  });
});
