import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { HocuspocusAuthRejection } from './auth-token-schema.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import { runRemovalRedirectGuard } from './removal-redirect-guard.ts';

interface Harness {
  contentDir: string;
  cache: RecentlyRemovedDocs;
  warns: string[];
  run: (documentName: DocumentPath) => Promise<unknown>;
  cleanup: () => void;
}

function makeHarness(opts: { documentExists?: (path: DocumentPath) => boolean } = {}): Harness {
  const contentDir = mkdtempSync(join(tmpdir(), 'ok-removal-guard-'));
  const cache = new RecentlyRemovedDocs();
  const warns: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]): void => {
    warns.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
  };

  const run = async (documentName: DocumentPath): Promise<unknown> => {
    let thrown: unknown = null;
    try {
      await runRemovalRedirectGuard(documentName, {
        recentlyRemovedDocs: cache,
        documentExists: opts.documentExists ?? ((path) => existsSync(join(contentDir, path))),
      });
    } catch (err) {
      thrown = err;
    }
    return thrown;
  };

  return {
    contentDir,
    cache,
    warns,
    run,
    cleanup: () => {
      console.warn = originalWarn;
      try {
        rmSync(contentDir, { recursive: true, force: true });
      } catch {}
    },
  };
}

describe('runRemovalRedirectGuard', () => {
  let harness: Harness;

  beforeEach(() => {
    resetMetrics();
    harness = makeHarness();
  });
  afterEach(() => {
    harness.cleanup();
  });

  test('recreation collision (G5) admits — cache invalidated by create-page upstream', async () => {
    writeFileSync(join(harness.contentDir, 'foo.md'), '# foo');
    harness.cache.setRenamed(storedDocumentPath('foo.md'), storedDocumentPath('bar.md'));
    harness.cache.delete(storedDocumentPath('foo.md'));
    expect(harness.cache.has(storedDocumentPath('foo.md'))).toBe(false);

    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeNull();
  });

  test('G5 defense-in-depth: deleted entry + file present → guard drops stale entry and admits', async () => {
    writeFileSync(join(harness.contentDir, 'foo.md'), '# recreated');
    harness.cache.setDeleted(storedDocumentPath('foo.md'));

    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeNull();
    expect(harness.cache.has(storedDocumentPath('foo.md'))).toBe(false);
    expect(getMetrics().authDocDeletedCount).toBe(0);
  });

  test('cache-claim authority: stale renamed entry + present file → redirect (failed-rename rollback)', async () => {
    writeFileSync(join(harness.contentDir, 'foo.md'), '# foo (in flight)');
    harness.cache.setRenamed(storedDocumentPath('foo.md'), storedDocumentPath('bar.md'));

    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    expect((thrown as HocuspocusAuthRejection).kind).toBe('rename-redirect');
    expect((thrown as HocuspocusAuthRejection).payload).toBe('bar.md');
  });

  test('no file and no cache entry admits (legitimate first-write may follow)', async () => {
    const thrown = await harness.run(storedDocumentPath('not-yet-created.md'));
    expect(thrown).toBeNull();
  });

  test('single-hop rename redirect: file at newDocumentPath → throws rename-redirect with payload', async () => {
    writeFileSync(join(harness.contentDir, 'bar.md'), '# bar');
    harness.cache.setRenamed(storedDocumentPath('foo.md'), storedDocumentPath('bar.md'));

    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    const rej = thrown as HocuspocusAuthRejection;
    expect(rej.kind).toBe('rename-redirect');
    expect(rej.payload).toBe('bar.md');
    expect(rej.reason).toBe('rename-redirect:bar.md');
    expect(getMetrics().authRenameRedirectCount).toBe(1);
  });

  test('single-hop delete: cache says deleted, no file → throws doc-deleted', async () => {
    harness.cache.setDeleted(storedDocumentPath('foo.md'));

    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    const rej = thrown as HocuspocusAuthRejection;
    expect(rej.kind).toBe('doc-deleted');
    expect(rej.payload).toBeUndefined();
    expect(rej.reason).toBe('doc-deleted');
    expect(getMetrics().authDocDeletedCount).toBe(1);
    expect(getMetrics().authRenameRedirectCount).toBe(0);
  });

  test('multi-hop chain walk terminates at file-exists target', async () => {
    writeFileSync(join(harness.contentDir, 'C.md'), '# C');
    harness.cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    harness.cache.setRenamed(storedDocumentPath('B.md'), storedDocumentPath('C.md'));

    const thrown = await harness.run(storedDocumentPath('A.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    const rej = thrown as HocuspocusAuthRejection;
    expect(rej.kind).toBe('rename-redirect');
    expect(rej.payload).toBe('C.md');
    expect(getMetrics().authRenameRedirectCount).toBe(1);
  });

  test('chain walk lands on a deleted entry mid-chain → throws doc-deleted', async () => {
    harness.cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    harness.cache.setDeleted(storedDocumentPath('B.md'));

    const thrown = await harness.run(storedDocumentPath('A.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    const rej = thrown as HocuspocusAuthRejection;
    expect(rej.kind).toBe('doc-deleted');
    expect(getMetrics().authDocDeletedCount).toBe(1);
  });

  test('chain walk lands on a deleted entry whose file was recreated → redirect to terminal, drop stale entry', async () => {
    writeFileSync(join(harness.contentDir, 'B.md'), '# B recreated');
    harness.cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    harness.cache.setDeleted(storedDocumentPath('B.md'));

    const thrown = await harness.run(storedDocumentPath('A.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    const rej = thrown as HocuspocusAuthRejection;
    expect(rej.kind).toBe('rename-redirect');
    expect(rej.payload).toBe('B.md');
    expect(harness.cache.has(storedDocumentPath('B.md'))).toBe(false);
    expect(getMetrics().authRenameRedirectCount).toBe(1);
    expect(getMetrics().authDocDeletedCount).toBe(0);
  });

  test('chain walk that runs off the end (no file, no cache entry) still redirects (in-flight rename)', async () => {
    harness.cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    const thrown = await harness.run(storedDocumentPath('A.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    expect((thrown as HocuspocusAuthRejection).kind).toBe('rename-redirect');
    expect((thrown as HocuspocusAuthRejection).payload).toBe('B.md');
  });

  test('pathological cycle (A → B → A) admits with structured warn (no infinite loop)', async () => {
    harness.cache.setRenamed(storedDocumentPath('A.md'), storedDocumentPath('B.md'));
    harness.cache.setRenamed(storedDocumentPath('B.md'), storedDocumentPath('A.md'));

    const thrown = await harness.run(storedDocumentPath('A.md'));
    expect(thrown).toBeNull();
    const cycleWarns = harness.warns.filter((w) => w.includes('removal-redirect-chain-cycle'));
    expect(cycleWarns.length).toBe(1);
    expect(cycleWarns[0]).toContain('"documentName":"A.md"');
    expect(getMetrics().removalRedirectChainCycles).toBe(1);
  });

  test('internal error from cache lookup falls through to admit + structured warn + counter', async () => {
    const throwingHarness = makeHarness({
      documentExists: () => {
        throw new Error('synthetic fs failure');
      },
    });
    throwingHarness.cache.setDeleted(storedDocumentPath('A.md'));
    try {
      const thrown = await throwingHarness.run(storedDocumentPath('A.md'));
      expect(thrown).toBeNull();
      const errorWarns = throwingHarness.warns.filter((w) =>
        w.includes('removal-redirect-extension-error'),
      );
      expect(errorWarns.length).toBe(1);
      expect(errorWarns[0]).toContain('"message":"synthetic fs failure"');
      expect(getMetrics().authRemovalGuardErrors).toBe(1);
    } finally {
      throwingHarness.cleanup();
    }
  });

  test('HocuspocusAuthRejection rethrow path does NOT increment the bypass counter', async () => {
    harness.cache.setDeleted(storedDocumentPath('foo.md'));
    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
    expect(getMetrics().authRemovalGuardErrors).toBe(0);
  });

  test('HocuspocusAuthRejection thrown by the algorithm is NOT swallowed by the catch', async () => {
    harness.cache.setDeleted(storedDocumentPath('foo.md'));
    const thrown = await harness.run(storedDocumentPath('foo.md'));
    expect(thrown).toBeInstanceOf(HocuspocusAuthRejection);
  });

  test('counters increment exactly once per rejection emit', async () => {
    writeFileSync(join(harness.contentDir, 'b.md'), '# b');
    harness.cache.setRenamed(storedDocumentPath('a.md'), storedDocumentPath('b.md'));
    harness.cache.setDeleted(storedDocumentPath('c.md'));

    await harness.run(storedDocumentPath('a.md'));
    await harness.run(storedDocumentPath('c.md'));

    expect(getMetrics().authRenameRedirectCount).toBe(1);
    expect(getMetrics().authDocDeletedCount).toBe(1);
  });
});
