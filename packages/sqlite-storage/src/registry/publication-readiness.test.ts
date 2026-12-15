import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TEXT_ASSET_CLASS } from '@inkeep/openknowledge-core/asset-type';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  ExecCatalogPlan,
  ExecCatalogRequest,
} from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type { BrainDb, BrainTransaction, Synchronous } from '../db/contract.ts';
import { applyLocalBrainMigrations } from '../db/migrate.ts';
import { type NodeBrainDb, openNodeSqliteDb } from '../db/open.ts';
import { assetEtagOf } from './asset-records.ts';
import { NamespaceReplica } from './namespace-replica.ts';
import { createSqliteDocRegistry, type SqliteDocRegistry } from './registry.ts';

const attribution = { actor: 'tester', session: 'publication-readiness', summary: undefined };

interface HeldTransaction {
  readonly reached: Promise<void>;
  release(): void;
}

class DatabaseSeam {
  readonly db: BrainDb;
  private holdAt: number | undefined;
  private calls = 0;
  private releaseHold: (() => void) | undefined;
  private reachedHold: (() => void) | undefined;
  private drained: Promise<void> = Promise.resolve();
  private drizzleFails = false;
  private afterCommit: Error | undefined;

  constructor(inner: NodeBrainDb) {
    this.db = new Proxy(inner, {
      get: (target, property, receiver) => {
        if (property === 'drizzle' && this.drizzleFails)
          throw new Error('the catalog replica could not be read');
        if (property === 'transaction')
          return <T>(
            fn: (tx: BrainTransaction) => Synchronous<T>,
            options?: Parameters<BrainDb['transaction']>[1],
          ): Promise<T> => {
            this.calls += 1;
            const afterCommit = this.afterCommit;
            this.afterCommit = undefined;
            const commitThenThrow = (run: Promise<T>): Promise<T> =>
              afterCommit === undefined
                ? run
                : run.then(() => {
                    throw afterCommit;
                  });
            if (this.holdAt !== this.calls) return commitThenThrow(target.transaction(fn, options));
            this.reachedHold?.();
            return commitThenThrow(this.drained.then(() => target.transaction(fn, options)));
          };
        const value = Reflect.get(target, property, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainDb;
  }

  holdTransactionAt(call: number): HeldTransaction {
    this.releaseHold?.();
    this.calls = 0;
    this.holdAt = call;
    const reached = new Promise<void>((resolve) => {
      this.reachedHold = resolve;
    });
    this.drained = new Promise<void>((resolve) => {
      this.releaseHold = resolve;
    });
    return { reached, release: () => this.releaseHold?.() };
  }

  stopHolding(): void {
    this.holdAt = undefined;
    this.releaseHold?.();
  }

  failNextTransactionAfterCommit(error: Error): void {
    this.afterCommit = error;
  }

  failReplicaReads(): void {
    this.drizzleFails = true;
  }

  resumeReplicaReads(): void {
    this.drizzleFails = false;
  }
}

let directory: string;
let db: NodeBrainDb;
let seam: DatabaseSeam;
let brainId: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'ok-publication-readiness-'));
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  seam = new DatabaseSeam(db);
  brainId = randomUUID();
});

afterEach(() => {
  seam.stopHolding();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

async function openRegistry(readiness = true): Promise<SqliteDocRegistry> {
  await applyLocalBrainMigrations(db);
  return createSqliteDocRegistry({
    db: seam.db,
    brainId,
    ...(readiness ? { publicationReadiness: true } : {}),
  });
}

function execRequest(overrides: Partial<ExecCatalogRequest> = {}): ExecCatalogRequest {
  return {
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    attribution,
    ...overrides,
  };
}

function writePlan(plan: ExecCatalogPlan, database: BrainDb): Promise<void> {
  if (!plan.ok) throw new Error('the exec catalog plan was refused');
  return database.transaction((transaction) => plan.sql(transaction as never));
}

test('a document is unready while its create is in flight and serves once the replica applies it', async () => {
  const registry = await openRegistry();
  const held = seam.holdTransactionAt(1);
  const creating = registry.create(storedDocumentPath('notes.md'), attribution);
  await held.reached;
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(false);
  held.release();
  expect(await creating).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
});

test('both names of a rename are unready while it is in flight and serve once the replica applies it', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('notes.md'), attribution);
  const held = seam.holdTransactionAt(1);
  const renaming = registry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes.md'),
    to: storedDocumentPath('journal.md'),
    attribution,
  });
  await held.reached;
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(false);
  expect(registry.published(storedDocumentPath('journal.md'))).toBe(false);
  expect(registry.published(storedDocumentPath('other.md'))).toBe(true);
  held.release();
  expect(await renaming).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  expect(registry.published(storedDocumentPath('journal.md'))).toBe(true);
});

test('a delete is unready while it is in flight and serves once the replica applies it', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('notes.md'), attribution);
  const held = seam.holdTransactionAt(1);
  const deleting = registry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes.md'),
    attribution,
  });
  await held.reached;
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(false);
  held.release();
  expect(await deleting).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
});

test('a subtree delete holds every name under the folder and no name that merely shares its spelling prefix', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trips/notes.md'), attribution);
  const held = seam.holdTransactionAt(1);
  const deleting = registry.delete({ scope: 'subtree', path: 'trip', attribution });
  await held.reached;
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(false);
  expect(registry.published(storedDocumentPath('trips/notes.md'))).toBe(true);
  held.release();
  expect(await deleting).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(true);
});

test('a subtree rename holds every name under both folders and no name that merely shares either spelling prefix', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('trips/notes.md'), attribution);
  await registry.create(storedDocumentPath('voyages/notes.md'), attribution);
  const held = seam.holdTransactionAt(1);
  const renaming = registry.rename({ scope: 'subtree', from: 'trip', to: 'voyage', attribution });
  await held.reached;
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(false);
  expect(registry.published(storedDocumentPath('voyage/notes.md'))).toBe(false);
  expect(registry.published(storedDocumentPath('trips/notes.md'))).toBe(true);
  expect(registry.published(storedDocumentPath('voyages/notes.md'))).toBe(true);
  held.release();
  expect(await renaming).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(true);
  expect(registry.published(storedDocumentPath('voyage/notes.md'))).toBe(true);
});

test('a restored page and a restored subtree stay unready until the replica reload finishes', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('trip/notes.md'), attribution);
  await registry.create(storedDocumentPath('kept.md'), attribution);
  const page = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('kept.md'),
    attribution,
  });
  const folder = await registry.delete({ scope: 'subtree', path: 'trip', attribution });
  if (!page.ok || page.tombstone === undefined || !folder.ok || folder.tombstone === undefined)
    throw new Error('seeding a tombstone failed');

  const heldPage = seam.holdTransactionAt(2);
  const restoringPage = registry.restoreDeleted({ tombstone: page.tombstone, attribution });
  await heldPage.reached;
  expect(registry.published(storedDocumentPath('kept.md'))).toBe(false);
  heldPage.release();
  expect(await restoringPage).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('kept.md'))).toBe(true);

  const heldFolder = seam.holdTransactionAt(2);
  const restoringFolder = registry.restoreDeleted({ tombstone: folder.tombstone, attribution });
  await heldFolder.reached;
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(false);
  heldFolder.release();
  expect(await restoringFolder).toMatchObject({ ok: true });
  expect(registry.published(storedDocumentPath('trip/notes.md'))).toBe(true);
});

test('a refused rename serves both of its names again', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('notes.md'), attribution);
  await registry.create(storedDocumentPath('journal.md'), attribution);
  expect(
    await registry.rename({
      scope: 'doc',
      from: storedDocumentPath('notes.md'),
      to: storedDocumentPath('journal.md'),
      attribution,
    }),
  ).toEqual({ ok: false, reason: 'duplicate' });
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  expect(registry.published(storedDocumentPath('journal.md'))).toBe(true);
});

test('an exec plan that is refused at planning time serves its names again', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('notes.md'), attribution);
  let refused: ExecCatalogPlan | undefined;
  await registry.runExecCommit(
    async (plan) => {
      refused = plan;
    },
    execRequest({ createdDocs: [storedDocumentPath('notes.md')] }),
  );
  expect(refused).toMatchObject({ ok: false, reason: 'duplicate' });
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
});

test('an exec that holds its plan keeps every name it touches unready until its replica applies the plan', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('gone/page.md'), attribution);
  await registry.create(storedDocumentPath('left/page.md'), attribution);
  const request = execRequest({
    createdFolders: ['brand'],
    deletedFolders: ['gone'],
    renamedFolders: [{ from: 'left', to: 'right' }],
    createdDocs: [storedDocumentPath('made/new.md')],
  });
  await registry.runExecCommit(async (plan) => {
    if (!plan.ok) throw new Error('the exec catalog plan was refused');
    expect(registry.published(storedDocumentPath('gone/page.md'))).toBe(false);
    expect(registry.published(storedDocumentPath('left/page.md'))).toBe(false);
    expect(registry.published(storedDocumentPath('right/page.md'))).toBe(false);
    expect(registry.published(storedDocumentPath('brand/page.md'))).toBe(false);
    expect(registry.published(storedDocumentPath('made/new.md'))).toBe(false);
    expect(registry.published(storedDocumentPath('untouched.md'))).toBe(true);
    await writePlan(plan, seam.db);
    expect(registry.published(storedDocumentPath('made/new.md'))).toBe(false);
    plan.settle();
    expect(registry.published(storedDocumentPath('made/new.md'))).toBe(true);
    expect(registry.published(storedDocumentPath('gone/page.md'))).toBe(true);
  }, request);
  expect(registry.published(storedDocumentPath('made/new.md'))).toBe(true);
  expect(registry.published(storedDocumentPath('right/page.md'))).toBe(true);
});

test('an exec whose canonical write committed but whose replica never applied it rebuilds and then serves the name', async () => {
  const registry = await openRegistry();
  const failure = new Error('the exec stopped after its canonical write');
  await expect(
    registry.runExecCommit(
      async (plan) => {
        await writePlan(plan, seam.db);
        expect(registry.published(storedDocumentPath('fresh.md'))).toBe(false);
        throw failure;
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    ),
  ).rejects.toBe(failure);
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('fresh.md'))).toEqual(expect.any(String));
});

test('an exec that committed and then failed to rebuild keeps its names unready until a later rebuild succeeds', async () => {
  const registry = await openRegistry();
  seam.failReplicaReads();
  const failure = new Error('the exec stopped after its canonical write');
  const thrown = await registry
    .runExecCommit(
      async (plan) => {
        await writePlan(plan, seam.db);
        throw failure;
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors[0]).toBe(failure);
  expect((thrown as AggregateError).errors[1]).toBeInstanceOf(Error);
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(false);

  seam.resumeReplicaReads();
  await registry.enumerate();
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('fresh.md'))).toEqual(expect.any(String));
});

test('another operation that fails leaves a name this operation left unready still unready', async () => {
  const registry = await openRegistry();
  seam.failReplicaReads();
  await expect(
    registry.runExecCommit(
      async (plan) => {
        await writePlan(plan, seam.db);
        throw new Error('the exec stopped after its canonical write');
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    ),
  ).rejects.toBeInstanceOf(AggregateError);
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(false);

  let refused: ExecCatalogPlan | undefined;
  await registry.runExecCommit(
    async (plan) => {
      refused = plan;
    },
    execRequest({
      renamedDocs: [
        { from: storedDocumentPath('missing.md'), to: storedDocumentPath('nowhere.md') },
      ],
    }),
  );
  expect(refused).toMatchObject({ ok: false });
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(false);

  seam.resumeReplicaReads();
  await registry.enumerate();
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(true);
});

test('an exec whose catalog transaction rejected after its sql ran invalidates the name, repairs the unchanged replica and then serves it again', async () => {
  const registry = await openRegistry();
  const changes: boolean[] = [];
  const stop = registry.onChange(() =>
    changes.push(registry.published(storedDocumentPath('fresh.md'))),
  );
  const failure = new Error('the catalog transaction rejected');
  await expect(
    registry.runExecCommit(
      async (plan) => {
        if (!plan.ok) throw new Error('the exec catalog plan was refused');
        await seam.db.transaction((transaction) => {
          plan.sql(transaction as never);
          throw failure;
        });
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    ),
  ).rejects.toBe(failure);
  stop();

  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('fresh.md'))).toBeUndefined();
  expect(changes).toEqual([false, false, true]);
});

test('an exec whose canonical commit succeeded without settling its replica reports the failed repair through the committed boundary', async () => {
  const registry = await openRegistry();
  seam.failReplicaReads();
  let readinessAtSuccess: boolean | undefined;
  const thrown = await registry
    .runExecCommit(
      async (plan) => {
        await writePlan(plan, seam.db);
        readinessAtSuccess = registry.published(storedDocumentPath('fresh.md'));
        return 'committed';
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    )
    .then(
      () => undefined,
      (error: unknown) => error,
    );

  expect(readinessAtSuccess).toBe(false);
  expect(thrown).toBeInstanceOf(AggregateError);
  expect((thrown as AggregateError).errors).toHaveLength(1);
  expect((thrown as AggregateError).errors[0]).toBeInstanceOf(Error);
  expect((thrown as AggregateError).message).toContain('The catalog commit succeeded');
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(false);
  expect(registry.idForPath(storedDocumentPath('fresh.md'))).toBeUndefined();

  seam.resumeReplicaReads();
  await registry.enumerate();
  expect(registry.published(storedDocumentPath('fresh.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('fresh.md'))).toEqual(expect.any(String));
});

test('an applied create notifies listeners after its publication token is gone', async () => {
  const registry = await openRegistry();
  const changes: boolean[] = [];
  const stop = registry.onChange(() =>
    changes.push(registry.published(storedDocumentPath('notes.md'))),
  );
  const created = await registry.create(storedDocumentPath('notes.md'), attribution);
  stop();

  expect(created).toMatchObject({ ok: true });
  expect(changes.length).toBeGreaterThan(0);
  expect(changes[0]).toBe(false);
  expect(changes.at(-1)).toBe(true);
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
});

test('a restore notifies listeners only after its publication token is gone', async () => {
  const registry = await openRegistry();
  await registry.create(storedDocumentPath('notes.md'), attribution);
  const deleted = await registry.delete({
    scope: 'doc',
    path: storedDocumentPath('notes.md'),
    attribution,
  });
  if (!deleted.ok || deleted.tombstone === undefined) throw new Error('seeding a tombstone failed');

  const changes: boolean[] = [];
  const stop = registry.onChange(() =>
    changes.push(registry.published(storedDocumentPath('notes.md'))),
  );
  const restored = await registry.restoreDeleted({
    tombstone: deleted.tombstone,
    attribution,
  });
  stop();

  expect(restored).toMatchObject({ ok: true });
  expect(changes.length).toBeGreaterThan(1);
  expect(changes[0]).toBe(false);
  expect(changes.at(-1)).toBe(true);
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
});

test('without the option every name serves and the catalog operations behave as before', async () => {
  const registry = await openRegistry(false);
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  const held = seam.holdTransactionAt(1);
  const creating = registry.create(storedDocumentPath('notes.md'), attribution);
  await held.reached;
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  held.release();
  expect(await creating).toMatchObject({ ok: true });
  await expect(
    registry.rename({
      scope: 'doc',
      from: storedDocumentPath('notes.md'),
      to: storedDocumentPath('journal.md'),
      attribution,
    }),
  ).resolves.toMatchObject({ ok: true });
  expect(registry.list()).toEqual(['journal.md']);
});

test('a direct create whose catalog transaction committed and then threw keeps the name unready until the repair restores it', async () => {
  const registry = await openRegistry();
  const failure = new Error('post-commit bookkeeping failed');
  seam.failNextTransactionAfterCommit(failure);

  await expect(registry.create(storedDocumentPath('notes.md'), attribution)).rejects.toBe(failure);

  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toEqual(expect.any(String));
});

test('a direct create whose catalog transaction committed and then threw stays unavailable until the existing owner repairs it', async () => {
  const registry = await openRegistry();
  seam.failReplicaReads();
  const failure = new Error('post-commit bookkeeping failed');
  seam.failNextTransactionAfterCommit(failure);

  await expect(registry.create(storedDocumentPath('notes.md'), attribution)).rejects.toBe(failure);

  expect(registry.published(storedDocumentPath('notes.md'))).toBe(false);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toBeUndefined();

  seam.resumeReplicaReads();
  await registry.enumerate();
  expect(registry.published(storedDocumentPath('notes.md'))).toBe(true);
  expect(registry.idForPath(storedDocumentPath('notes.md'))).toEqual(expect.any(String));
});

test('without the option, a create that committed and then threw while the replica could not be read is listed by the next advisory read', async () => {
  const registry = await openRegistry(false);
  expect(await registry.admittedNames()).toEqual([]);
  seam.failReplicaReads();
  const failure = new Error('post-commit bookkeeping failed');
  seam.failNextTransactionAfterCommit(failure);

  await expect(registry.create(storedDocumentPath('notes.md'), attribution)).rejects.toBe(failure);
  seam.resumeReplicaReads();

  expect(await registry.admittedNames()).toEqual(['notes.md']);
});

test('without the option, a create whose replica apply threw is listed by the next advisory read', async () => {
  const registry = await openRegistry(false);
  expect(await registry.admittedNames()).toEqual([]);
  const failure = new Error('the replica could not apply the create');
  const addDoc = vi.spyOn(NamespaceReplica.prototype, 'addDoc').mockImplementationOnce(() => {
    throw failure;
  });
  onTestFinished(() => {
    addDoc.mockRestore();
  });

  await expect(registry.create(storedDocumentPath('notes.md'), attribution)).rejects.toBe(failure);

  expect(await registry.admittedNames()).toEqual(['notes.md']);
});

async function storeTextFile(registry: SqliteDocRegistry, filename: string, text: string) {
  const created = await registry.createAsset({
    folder: '',
    filename,
    ext: TEXT_ASSET_CLASS,
    sha256: createHash('sha256').update(text).digest('hex'),
    byteLength: new TextEncoder().encode(text).byteLength,
    contentType: 'text/plain; charset=utf-8',
    uploadedBy: 'tester',
    uploadedVia: 'publication-readiness',
    now: new Date(),
  });
  if (!created.ok) throw new Error(`${filename} was not stored: ${created.reason}`);
  const record = registry.resolveAssetPath(created.record.path);
  if (record === undefined) throw new Error(`${filename} is not a live stored file`);
  return { etag: assetEtagOf(record) };
}

test('without the option, a stored file swapped for a document whose transaction committed and then threw is listed by the next advisory read', async () => {
  const registry = await openRegistry(false);
  const text = '{"debug":true}\n';
  const file = await storeTextFile(registry, 'config.json', text);
  expect(await registry.admittedNames()).toEqual([]);
  const failure = new Error('post-commit bookkeeping failed');
  seam.failNextTransactionAfterCommit(failure);

  await expect(
    registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: file.etag,
      text,
      attribution,
    }),
  ).rejects.toBe(failure);

  expect(await registry.admittedNames()).toEqual(['config.json']);
});

test('without the option, a stored file swapped for a document whose replica apply threw is listed by the next advisory read', async () => {
  const registry = await openRegistry(false);
  const text = '{"debug":true}\n';
  const file = await storeTextFile(registry, 'config.json', text);
  expect(await registry.admittedNames()).toEqual([]);
  const failure = new Error('the replica could not apply the swap');
  const addDoc = vi.spyOn(NamespaceReplica.prototype, 'addDoc').mockImplementationOnce(() => {
    throw failure;
  });
  onTestFinished(() => {
    addDoc.mockRestore();
  });

  await expect(
    registry.swapAssetForDocument({
      path: 'config.json',
      expectedEtag: file.etag,
      text,
      attribution,
    }),
  ).rejects.toBe(failure);

  expect(await registry.admittedNames()).toEqual(['config.json']);
});

test('without the option, an exec whose canonical write committed but which threw before its replica applied it is listed by the next advisory read', async () => {
  const registry = await openRegistry(false);
  expect(await registry.admittedNames()).toEqual([]);
  const failure = new Error('the exec stopped after its canonical write');

  await expect(
    registry.runExecCommit(
      async (plan) => {
        await writePlan(plan, seam.db);
        throw failure;
      },
      execRequest({ createdDocs: [storedDocumentPath('fresh.md')] }),
    ),
  ).rejects.toBe(failure);

  expect(await registry.admittedNames()).toEqual(['fresh.md']);
});

test('the advisory read returns the same frozen list until the catalog changes, and a new one after a create, a rename and a delete', async () => {
  const registry = await openRegistry(false);
  const empty = await registry.admittedNames();
  expect(Object.isFrozen(empty)).toBe(true);
  expect(await registry.admittedNames()).toBe(empty);

  await registry.create(storedDocumentPath('notes.md'), attribution);
  const created = await registry.admittedNames();
  expect(created).toEqual(['notes.md']);
  expect(await registry.admittedNames()).toBe(created);

  await registry.rename({
    scope: 'doc',
    from: storedDocumentPath('notes.md'),
    to: storedDocumentPath('journal.md'),
    attribution,
  });
  const renamed = await registry.admittedNames();
  expect(renamed).toEqual(['journal.md']);
  expect(renamed).not.toBe(created);

  await registry.delete({ scope: 'doc', path: storedDocumentPath('journal.md'), attribution });
  const deleted = await registry.admittedNames();
  expect(deleted).toEqual([]);
  expect(deleted).not.toBe(renamed);
});
