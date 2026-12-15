import { describe, expect, test } from 'vitest';
import type { LocalPresence, ReviewOperation } from '../review-snapshot.ts';
import type {
  FolderSyncRenameDependency,
  FolderSyncSnapshotEntry,
  FolderSyncSnapshotSubject,
} from './api.ts';
import {
  FolderSyncReviewCloud,
  parseServerItemKey,
  type ReviewLocalView,
  serverItemKey,
} from './review-cloud.ts';
import type { FolderSyncSession } from './session.ts';

const identity = { bindingId: 'b1', incarnationId: 'i1' };
const digest = (hex: string) => `sha256:${hex.padEnd(64, '0')}`;
const hex = (value: string) => value.padEnd(64, '0');

interface Cloud {
  readonly documents: Map<string, { itemId: string; version: string; digest: string }>;
  readonly absent: Map<string, string>;
  readonly dependencies: FolderSyncRenameDependency[];
  readonly requests: { subjects: FolderSyncSnapshotSubject[]; renames: unknown[] }[];
}

function fakeSession(cloud: Cloud): FolderSyncSession {
  const entryFor = (subject: FolderSyncSnapshotSubject, index: number): FolderSyncSnapshotEntry => {
    if (subject.kind === 'item') {
      const found = [...cloud.documents.entries()].find(
        ([, doc]) => doc.itemId === subject.item.itemId,
      );
      if (found === undefined) return { index, subject, kind: 'missing' };
      const [path, doc] = found;
      return {
        index,
        subject,
        kind: 'document',
        item: { kind: 'document', itemId: doc.itemId },
        version: doc.version,
        path,
        parent: { kind: 'root' },
        pathVersion: `pv-${path}`,
        content: { source: '', digest: doc.digest, length: 0 },
      };
    }
    const doc = cloud.documents.get(subject.path);
    if (doc !== undefined)
      return {
        index,
        subject,
        kind: 'document',
        item: { kind: 'document', itemId: doc.itemId },
        version: doc.version,
        path: subject.path,
        parent: { kind: 'root' },
        pathVersion: `pv-${subject.path}`,
        content: { source: '', digest: doc.digest, length: 0 },
      };
    return {
      index,
      subject,
      kind: 'absent',
      path: subject.path,
      parent: { kind: 'root' },
      pathVersion: cloud.absent.get(subject.path) ?? `pv-${subject.path}`,
    };
  };
  return {
    ready: async () => identity,
    api: {
      snapshot: async (
        _identity: unknown,
        subjects: readonly FolderSyncSnapshotSubject[],
        renames: readonly unknown[] = [],
      ) => {
        cloud.requests.push({ subjects: [...subjects], renames: [...renames] });
        return {
          entries: subjects.map(entryFor),
          dependencies: renames.length === 0 ? [] : cloud.dependencies,
        };
      },
    },
  } as unknown as FolderSyncSession;
}

function local(
  bases: Record<string, string>,
  presence: Record<string, LocalPresence | null> = {},
  pages: { readonly ids?: Record<string, string>; readonly excluded?: readonly string[] } = {},
): ReviewLocalView {
  return {
    documentBase: (relPath: string) => bases[relPath] ?? null,
    assetBase: () => null,
    presence: async (relPath: string) => presence[relPath] ?? null,
    documentIdentity: (relPath: string) => pages.ids?.[relPath] ?? null,
    admits: (relPath: string) => !(pages.excluded ?? []).includes(relPath),
  };
}

function op(fields: Partial<ReviewOperation> & Pick<ReviewOperation, 'operationId' | 'kind'>) {
  return {
    entity: `e-${fields.operationId}`,
    lane: 'document',
    itemId: null,
    sourcePath: null,
    destinationPath: null,
    local: null,
    intendedDigest: null,
    expectedCloud: [],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
    ...fields,
  } as ReviewOperation;
}

function emptyCloud(): Cloud {
  return { documents: new Map(), absent: new Map(), dependencies: [], requests: [] };
}

describe('FolderSyncReviewCloud', () => {
  test('binds existing items to the server identity and version, keeps a destination absence version, and marks an overwrite of changed cloud content so it can never match', async () => {
    const cloud = emptyCloud();
    cloud.documents.set('kept.md', { itemId: 'd-kept', version: 'v-kept', digest: digest('aa') });
    cloud.documents.set('drifted.md', {
      itemId: 'd-drift',
      version: 'v-drift',
      digest: digest('cc'),
    });
    cloud.absent.set('new/fresh.md', 'pv-fresh');
    const binder = new FolderSyncReviewCloud(
      fakeSession(cloud),
      local({ 'kept.md': hex('aa'), 'drifted.md': hex('bb') }),
    );
    const { operations, gaps } = await binder.bind(
      [
        op({
          operationId: 'op-1',
          kind: 'update',
          itemId: 'doc:kept',
          destinationPath: 'kept.md',
          local: { path: 'kept.md', presence: { kind: 'present', digest: 'x' } },
          intendedDigest: 'x',
          expectedCloud: [{ kind: 'version', itemId: 'doc:kept', version: 'unobserved:aa' }],
        }),
        op({
          operationId: 'op-2',
          kind: 'delete',
          itemId: 'doc:drifted',
          sourcePath: 'drifted.md',
          local: { path: 'drifted.md', presence: { kind: 'absent' } },
          expectedCloud: [{ kind: 'version', itemId: 'doc:drifted', version: 'unobserved:bb' }],
        }),
        op({
          operationId: 'op-3',
          kind: 'create',
          destinationPath: 'new/fresh.md',
          local: { path: 'new/fresh.md', presence: { kind: 'present', digest: 'y' } },
          intendedDigest: 'y',
          expectedCloud: [{ kind: 'absent', path: 'new/fresh.md' }],
        }),
      ],
      new Set(),
    );
    expect(gaps).toEqual([]);
    expect(operations.map((entry) => [entry.itemId, entry.expectedCloud])).toEqual([
      ['document:d-kept', [{ kind: 'version', itemId: 'document:d-kept', version: 'v-kept' }]],
      [
        'document:d-drift',
        [{ kind: 'version', itemId: 'document:d-drift', version: 'cloud-changed:v-drift' }],
      ],
      [null, [{ kind: 'absent', path: 'new/fresh.md', version: 'pv-fresh' }]],
    ]);
    expect(cloud.requests[0]?.subjects).toEqual([
      { kind: 'path', path: 'kept.md' },
      { kind: 'path', path: 'drifted.md' },
      { kind: 'path', path: 'new' },
      { kind: 'path', path: 'new/fresh.md' },
    ]);
  });

  test('turns every enumerated backlink into an explicit derived update of the exact rewritten digest, inside, outside and self, and refuses enumeration it cannot trust', async () => {
    const cloud = emptyCloud();
    cloud.documents.set('a.md', { itemId: 'd-a', version: 'v-a', digest: digest('a0') });
    cloud.dependencies.push({
      index: 0,
      rename: { item: { kind: 'document', itemId: 'd-a' }, toPath: 'b.md' },
      kind: 'complete',
      references: {
        resource: { kind: 'references', target: { kind: 'document', itemId: 'd-a' } },
        version: 'refs-1',
      },
      referrers: [
        {
          item: { kind: 'document', itemId: 'd-in' },
          path: 'inside.md',
          version: 'v-in',
          current: { digest: digest('i0'), length: 1 },
          rewritten: { source: 'in', digest: digest('i1'), length: 2 },
        },
        {
          item: { kind: 'document', itemId: 'd-out' },
          path: 'elsewhere/out.md',
          version: 'v-out',
          current: { digest: digest('o0'), length: 1 },
          rewritten: { source: 'out', digest: digest('o1'), length: 3 },
        },
        {
          item: { kind: 'document', itemId: 'd-a' },
          path: 'a.md',
          version: 'v-a',
          current: { digest: digest('a0'), length: 1 },
          rewritten: { source: 'self', digest: digest('a1'), length: 4 },
        },
      ],
    });
    const rename = op({
      operationId: 'op-1',
      kind: 'rename',
      entity: 'doc:a',
      itemId: 'doc:a',
      sourcePath: 'a.md',
      destinationPath: 'b.md',
      local: { path: 'b.md', presence: { kind: 'present', digest: hex('a0') } },
      expectedCloud: [
        { kind: 'version', itemId: 'doc:a', version: 'unobserved:a0' },
        { kind: 'absent', path: 'b.md' },
      ],
    });
    const binder = new FolderSyncReviewCloud(
      fakeSession(cloud),
      local({ 'a.md': hex('a0') }, { 'inside.md': { kind: 'present', digest: hex('i0') } }),
    );
    const bound = await binder.bind([rename], new Set());
    expect(bound.gaps).toEqual([]);
    const derived = bound.operations.filter((entry) => entry.derived);
    expect(
      derived.map((entry) => [
        entry.entity,
        entry.destinationPath,
        entry.intendedDigest,
        entry.outsideBinding,
        entry.local?.path ?? null,
        entry.dependsOn,
        entry.expectedCloud,
      ]),
    ).toEqual([
      [
        'related:document:d-in',
        'inside.md',
        hex('i1'),
        false,
        'inside.md',
        ['op-1'],
        [{ kind: 'version', itemId: 'document:d-in', version: 'v-in' }],
      ],
      [
        'related:document:d-out',
        'elsewhere/out.md',
        hex('o1'),
        true,
        null,
        ['op-1'],
        [{ kind: 'version', itemId: 'document:d-out', version: 'v-out' }],
      ],
      [
        'doc:a',
        'b.md',
        hex('a1'),
        false,
        'b.md',
        ['op-1'],
        [{ kind: 'version', itemId: 'document:d-a', version: 'v-a' }],
      ],
    ]);

    const busy = await binder.bind([rename], new Set(['document:d-in']));
    expect(busy.gaps).toEqual([
      { operationId: 'op-1', path: 'inside.md', reason: 'linking-document-also-changed' },
    ]);
    expect(busy.operations.filter((entry) => entry.derived)).toEqual([]);

    cloud.dependencies.splice(0, 1, {
      index: 0,
      rename: { item: { kind: 'document', itemId: 'd-a' }, toPath: 'b.md' },
      kind: 'incomplete',
      reason: 'too_large',
    });
    const incomplete = await binder.bind([rename], new Set());
    expect(incomplete.gaps).toEqual([{ operationId: 'op-1', path: 'a.md', reason: 'too-large' }]);
  });

  test('a deletion of a page that moved in the cloud targets where it is now only when this folder syncs that path', async () => {
    const cloud = emptyCloud();
    cloud.documents.set('kept/a.md', { itemId: 'd-a', version: 'v-a', digest: digest('aa') });
    cloud.documents.set('outside/b.md', { itemId: 'd-b', version: 'v-b', digest: digest('bb') });
    const binder = new FolderSyncReviewCloud(
      fakeSession(cloud),
      local({}, {}, { ids: { 'old/a.md': 'd-a', 'old/b.md': 'd-b' }, excluded: ['outside/b.md'] }),
    );

    const bound = await binder.bind(
      [
        op({ operationId: 'delete-a', kind: 'delete', sourcePath: 'old/a.md' }),
        op({ operationId: 'delete-b', kind: 'delete', sourcePath: 'old/b.md' }),
      ],
      new Set(),
    );

    expect(
      bound.operations.map((operation) => ({
        operationId: operation.operationId,
        itemId: operation.itemId,
        cloudPath: operation.cloudPath,
      })),
    ).toEqual([
      { operationId: 'delete-a', itemId: 'document:d-a', cloudPath: 'kept/a.md' },
      { operationId: 'delete-b', itemId: null, cloudPath: undefined },
    ]);
  });

  test('observes item guards by identity and absence guards by path with their versions', async () => {
    const cloud = emptyCloud();
    cloud.documents.set('kept.md', { itemId: 'd-kept', version: 'v-2', digest: digest('aa') });
    cloud.absent.set('free.md', 'pv-free');
    const binder = new FolderSyncReviewCloud(fakeSession(cloud), local({}));
    const seen = await binder.observe([
      { kind: 'version', itemId: 'document:d-kept', version: 'v-1' },
      { kind: 'version', itemId: 'document:d-gone', version: 'v-1' },
      { kind: 'version', itemId: 'doc:unbound', version: 'v-1' },
      { kind: 'absent', path: 'free.md', version: 'pv-free' },
    ]);
    expect([...seen.cloudItems]).toEqual([
      ['document:d-kept', { kind: 'present', version: 'v-2' }],
      ['document:d-gone', { kind: 'absent' }],
    ]);
    expect([...seen.cloudPaths]).toEqual([['free.md', null]]);
    expect([...seen.cloudPathVersions]).toEqual([['free.md', 'pv-free']]);
  });

  test('server item keys round-trip and reject anything that is not a document or attachment', () => {
    expect(parseServerItemKey(serverItemKey({ kind: 'asset', itemId: 'x' }))).toEqual({
      kind: 'asset',
      itemId: 'x',
    });
    expect(parseServerItemKey('doc:notes')).toBeNull();
    expect(parseServerItemKey('document:')).toBeNull();
  });
});
