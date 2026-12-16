import { createHash } from 'node:crypto';
import {
  earlierSpelledFolderSyncOperation,
  FOLDER_SYNC_LIMITS,
  FOLDER_SYNC_OPERATION_KINDS,
  FolderSyncGuardResourceSchema,
  type FolderSyncOperation,
  FolderSyncOperationSchema,
  folderSyncCanonicalJson,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import { folderSyncDigest } from './digest.ts';
import {
  folderSyncPageHash,
  folderSyncRegistrationHash,
  prepareFolderSyncManifest,
} from './manifest.ts';

const ITEM = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const OTHER = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a02';
const FOLDER = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a03';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const root = { kind: 'root' } as const;
const snapshot = (version: string) => ({ kind: 'snapshot', version }) as const;
const after = (operationId: string) => ({ kind: 'after_operation', operationId }) as const;

function operation(input: unknown): FolderSyncOperation {
  return FolderSyncOperationSchema.parse(input);
}

function rename(operationId: string, fromPath: string, toPath: string, itemId = ITEM) {
  return operation({
    operationId,
    kind: 'document_rename',
    dependsOn: [],
    guards: [],
    fromPath,
    toPath,
    item: { resource: { kind: 'document', itemId }, expected: snapshot('v0') },
    destination: {
      resource: { kind: 'path', path: toPath, parent: root },
      predicate: 'absent',
      expected: snapshot('absent'),
    },
    effects: { createsFolders: [] },
  });
}

function update(operationId: string, expected: unknown, dependsOn: string[] = [], itemId = ITEM) {
  return operation({
    operationId,
    kind: 'document_update',
    dependsOn,
    guards: [],
    path: 'b.md',
    item: { resource: { kind: 'document', itemId }, expected },
    content: { digest: DIGEST, length: 4 },
  });
}

function create(operationId: string, path: string, overrides: Record<string, unknown> = {}) {
  return operation({
    operationId,
    kind: 'document_create',
    dependsOn: [],
    guards: [],
    path,
    destination: {
      resource: { kind: 'path', path, parent: root },
      predicate: 'absent',
      expected: snapshot('absent'),
    },
    effects: { createsFolders: [] },
    content: { digest: DIGEST, length: 4 },
    ...overrides,
  });
}

function rules(operations: FolderSyncOperation[]): string[] {
  const prepared = prepareFolderSyncManifest(operations);
  return prepared.ok ? [] : prepared.problems.map(({ rule }) => rule);
}

describe('prepareFolderSyncManifest', () => {
  test('accepts a rename followed by an edit that expects the rename receipt', () => {
    const prepared = prepareFolderSyncManifest([
      rename('r', 'a.md', 'b.md'),
      update('u', after('r'), ['r']),
    ]);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.manifest.manifestHash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(prepared.manifest.operations.map(({ produced }) => produced)).toEqual([
      [`document:${ITEM}`, 'path:a.md', 'path:b.md'],
      [`document:${ITEM}`],
    ]);
    expect(prepared.manifest.operations[1]?.dependencies).toEqual(['r']);
    expect(JSON.parse(prepared.manifest.operations[0]?.descriptor ?? '')).toMatchObject({
      operationId: 'r',
      fromPath: 'a.md',
    });
  });

  test('registers the exact guarded text sibling retirement without widening ordinary creates', () => {
    const guarded = create('page', 'README.md', {
      guards: [
        {
          resource: { kind: 'document', itemId: ITEM },
          expected: snapshot('document-version'),
        },
        {
          resource: { kind: 'path', path: 'README', parent: root },
          expected: snapshot('path-version'),
        },
      ],
    });
    const prepared = prepareFolderSyncManifest([guarded]);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.manifest.operations[0]?.produced).toEqual([
      `document:${ITEM}`,
      'path:README',
      'path:README.md',
    ]);

    const onlyItem = operation({
      ...guarded,
      operationId: 'only-item',
      guards: [guarded.guards[0]],
    });
    const wrongPath = operation({
      ...guarded,
      operationId: 'wrong-path',
      guards: [
        guarded.guards[0],
        {
          resource: { kind: 'path', path: 'OTHER', parent: root },
          expected: snapshot('path-version'),
        },
      ],
    });
    const nonPage = operation({
      ...guarded,
      operationId: 'non-page',
      path: 'README.txt',
      destination: {
        resource: { kind: 'path', path: 'README.txt', parent: root },
        predicate: 'absent',
        expected: snapshot('absent'),
      },
    });
    for (const candidate of [onlyItem, wrongPath, nonPage]) {
      const ordinary = prepareFolderSyncManifest([candidate]);
      expect(ordinary.ok).toBe(true);
      if (!ordinary.ok) continue;
      expect(ordinary.manifest.operations[0]?.produced).toEqual([`path:${candidate.path}`]);
    }
  });

  test('does not select a text sibling from an ambiguous guard set in either order', () => {
    const siblingGuard = {
      resource: { kind: 'document' as const, itemId: ITEM },
      expected: snapshot('document-version'),
    };
    const unrelatedGuard = {
      resource: { kind: 'document' as const, itemId: OTHER },
      expected: snapshot('unrelated-version'),
    };
    const pathGuard = {
      resource: { kind: 'path' as const, path: 'README', parent: root },
      expected: snapshot('path-version'),
    };
    for (const guards of [
      [siblingGuard, pathGuard, unrelatedGuard],
      [unrelatedGuard, pathGuard, siblingGuard],
    ]) {
      const prepared = prepareFolderSyncManifest([create('page', 'README.md', { guards })]);
      expect(prepared.ok).toBe(true);
      if (!prepared.ok) continue;
      expect(prepared.manifest.operations[0]?.produced).toEqual(['path:README.md']);
    }
  });

  test('hashes the exact intent: equal manifests agree and any changed condition differs', () => {
    const hash = (operations: FolderSyncOperation[]) => {
      const prepared = prepareFolderSyncManifest(operations);
      if (!prepared.ok) throw new Error('expected a valid manifest');
      return prepared.manifest;
    };
    const base = hash([rename('r', 'a.md', 'b.md')]);
    expect(hash([rename('r', 'a.md', 'b.md')]).manifestHash).toBe(base.manifestHash);
    const changed = hash([
      operation({
        ...rename('r', 'a.md', 'b.md'),
        item: { ...rename('r', 'a.md', 'b.md').item, expected: snapshot('v1') },
      }),
    ]);
    expect(changed.manifestHash).not.toBe(base.manifestHash);
    expect(changed.operations[0]?.operationHash).not.toBe(base.operations[0]?.operationHash);
    expect(hash([rename('r', 'a.md', 'c.md')]).manifestHash).not.toBe(base.manifestHash);
  });

  test('refuses duplicate operations and unknown, repeated or self dependencies', () => {
    expect(rules([create('c', 'a.md'), create('c', 'b.md')])).toEqual(['duplicate_operation']);
    expect(rules([create('c', 'a.md', { dependsOn: ['missing'] })])).toContain(
      'unknown_dependency',
    );
    expect(rules([create('c', 'a.md', { dependsOn: ['c'] })])).toContain('dependency_cycle');
    expect(rules([create('d', 'b.md'), create('c', 'a.md', { dependsOn: ['d', 'd'] })])).toContain(
      'duplicate_dependency',
    );
  });

  test('tells a forward dependency from a cycle', () => {
    expect(rules([create('c', 'a.md', { dependsOn: ['d'] }), create('d', 'b.md')])).toEqual([
      'forward_dependency',
    ]);
    expect(
      rules([create('c', 'a.md', { dependsOn: ['d'] }), create('d', 'b.md', { dependsOn: ['c'] })]),
    ).toEqual(['dependency_cycle']);
  });

  test('requires an afterOperation predecessor that is earlier, declared and producing', () => {
    expect(rules([update('u', after('r'), ['r']), rename('r', 'a.md', 'b.md')])).toContain(
      'forward_dependency',
    );
    expect(rules([rename('r', 'a.md', 'b.md'), update('u', after('r'))])).toEqual([
      'undeclared_predecessor',
      'overlapping_writes',
    ]);
    expect(rules([rename('r', 'a.md', 'b.md', OTHER), update('u', after('r'), ['r'])])).toEqual([
      'predecessor_not_producer',
    ]);
    expect(rules([update('u', after('ghost'), [])])).toEqual(['unknown_dependency']);
  });

  test('refuses a snapshot guard on a resource an earlier operation changed, and a skipped producer', () => {
    expect(rules([rename('r', 'a.md', 'b.md'), update('u', snapshot('v0'), ['r'])])).toEqual([
      'stale_guard',
    ]);
    expect(
      rules([
        rename('r', 'a.md', 'b.md'),
        update('u1', after('r'), ['r']),
        update('u2', after('r'), ['r', 'u1']),
      ]),
    ).toEqual(['stale_guard']);
    expect(
      rules([
        rename('r', 'a.md', 'b.md'),
        update('u1', after('r'), ['r']),
        update('u2', after('u1'), ['u1']),
      ]),
    ).toEqual([]);
  });

  test('refuses ambiguous writes to one resource and successors that contradict a predecessor', () => {
    expect(rules([update('u1', snapshot('v0')), update('u2', snapshot('v0'))])).toEqual([
      'stale_guard',
      'overlapping_writes',
    ]);
    const occupied = create('second', 'a.md', {
      dependsOn: ['first'],
      destination: {
        resource: { kind: 'path', path: 'a.md', parent: root },
        predicate: 'absent',
        expected: after('first'),
      },
    });
    expect(rules([create('first', 'a.md'), occupied])).toEqual(['overlapping_writes']);
    const vacated = create('recreate', 'a.md', {
      dependsOn: ['move'],
      destination: {
        resource: { kind: 'path', path: 'a.md', parent: root },
        predicate: 'absent',
        expected: after('move'),
      },
    });
    expect(rules([rename('move', 'a.md', 'b.md'), vacated])).toEqual([]);
    expect(rules([rename('move', 'a.md', 'b.md'), create('recreate', 'a.md')])).toEqual([
      'stale_guard',
      'overlapping_writes',
    ]);
  });

  test('checks destination paths, parents, item kinds, folders and repeated guards', () => {
    expect(
      rules([
        create('c', 'a.md', {
          destination: {
            resource: { kind: 'path', path: 'other.md', parent: root },
            predicate: 'absent',
            expected: snapshot('absent'),
          },
        }),
      ]),
    ).toEqual(['path_mismatch']);
    expect(
      rules([
        create('c', 'docs/a.md', {
          destination: {
            resource: { kind: 'path', path: 'docs/a.md', parent: root },
            predicate: 'absent',
            expected: snapshot('absent'),
          },
        }),
      ]),
    ).toEqual(['path_mismatch']);
    expect(
      rules([
        create('c', 'docs/a.md', {
          destination: {
            resource: {
              kind: 'path',
              path: 'docs/a.md',
              parent: { kind: 'folder', folderId: FOLDER },
            },
            predicate: 'absent',
            expected: snapshot('absent'),
          },
        }),
      ]),
    ).toEqual([]);
    expect(
      rules([
        update('u', snapshot('v0')),
        operation({
          ...update('x', snapshot('v0'), [], OTHER),
          item: { resource: { kind: 'asset', itemId: OTHER }, expected: snapshot('v0') },
        }),
      ]),
    ).toEqual(['item_kind_mismatch']);
    const mode = (kind: 'document' | 'asset') =>
      operation({
        operationId: `m-${kind}`,
        kind: 'document_mode',
        dependsOn: [],
        guards: [],
        path: 'b.md',
        item: { resource: { kind, itemId: ITEM }, expected: snapshot('v0') },
        executable: true,
      });
    expect(rules([mode('document')])).toEqual([]);
    expect(rules([mode('asset')])).toEqual(['item_kind_mismatch']);
    expect(
      rules([
        create('c', 'docs/a.md', {
          destination: {
            resource: {
              kind: 'path',
              path: 'docs/a.md',
              parent: { kind: 'new_folder', path: 'docs' },
            },
            predicate: 'absent',
            expected: snapshot('absent'),
          },
          effects: { createsFolders: ['elsewhere'] },
        }),
      ]),
    ).toEqual(['missing_parent_guard', 'folder_not_ancestor']);
    expect(
      rules([
        operation({
          ...update('u', snapshot('v0')),
          guards: [{ resource: { kind: 'document', itemId: ITEM }, expected: snapshot('v0') }],
        }),
      ]),
    ).toEqual(['duplicate_guard']);
    expect(rules([rename('r', 'a.md', 'a.md')])).toContain('path_mismatch');
  });

  test('lets a second file join a folder an earlier operation creates only through its receipt', () => {
    const first = create('first', 'new/one.md', {
      destination: {
        resource: { kind: 'path', path: 'new/one.md', parent: { kind: 'new_folder', path: 'new' } },
        predicate: 'absent',
        expected: snapshot('absent'),
      },
      effects: { createsFolders: ['new'] },
    });
    const second = (guards: unknown[], dependsOn: string[]) =>
      create('second', 'new/two.md', {
        dependsOn,
        guards,
        destination: {
          resource: {
            kind: 'path',
            path: 'new/two.md',
            parent: { kind: 'new_folder', path: 'new' },
          },
          predicate: 'absent',
          expected: snapshot('absent'),
        },
      });
    const folderGuard = (expected: unknown) => ({
      resource: { kind: 'path', path: 'new', parent: root },
      expected,
    });
    expect(rules([first, second([], ['first'])])).toEqual(['missing_parent_guard']);
    expect(rules([first, second([folderGuard(snapshot('absent'))], ['first'])])).toEqual([
      'stale_guard',
    ]);
    expect(rules([first, second([folderGuard(after('first'))], ['first'])])).toEqual([]);
  });
});

describe('prepareFolderSyncManifest at the staged operation limit', () => {
  const LIMIT = 20_000;

  function chainedUpdate(index: number): FolderSyncOperation {
    const previous = `u${index - 1}`;
    return {
      operationId: `u${index}`,
      kind: 'document_update',
      dependsOn: index === 0 ? [] : [previous],
      guards: [],
      path: 'b.md',
      item: {
        resource: { kind: 'document', itemId: ITEM },
        expected: index === 0 ? snapshot('v0') : after(previous),
      },
      content: { digest: DIGEST, length: 4 },
    };
  }

  function plainCreate(
    operationId: string,
    path: string,
    dependsOn: string[],
  ): FolderSyncOperation {
    return {
      operationId,
      kind: 'document_create',
      dependsOn,
      guards: [],
      path,
      destination: {
        resource: { kind: 'path', path, parent: root },
        predicate: 'absent',
        expected: snapshot('absent'),
      },
      effects: { createsFolders: [] },
      content: { digest: DIGEST, length: 4 },
    };
  }

  test('accepts a chain of edits to one item and hashes the manifest canonically', () => {
    const operations = Array.from({ length: LIMIT }, (_, index) => chainedUpdate(index));
    const prepared = prepareFolderSyncManifest(operations);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.manifest.operations).toHaveLength(LIMIT);
    expect(prepared.manifest.manifestHash).toBe(
      folderSyncDigest({
        protocol: 1,
        operations: prepared.manifest.operations.map(({ operationHash }) => operationHash),
      }),
    );
    expect(prepared.manifest.operations[7]?.operationHash).toBe(
      folderSyncDigest(earlierSpelledFolderSyncOperation(operations[7] as FolderSyncOperation)),
    );
  });

  test('reports a chain of forward dependencies without recursing once per link', () => {
    const operations = Array.from({ length: LIMIT }, (_, index) =>
      plainCreate(`c${index}`, `c${index}.md`, index + 1 < LIMIT ? [`c${index + 1}`] : []),
    );
    const found = rules(operations);
    expect(found).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
    expect(new Set(found)).toEqual(new Set(['forward_dependency']));
  });

  test('reports a long dependency cycle as a cycle', () => {
    const operations = Array.from({ length: LIMIT }, (_, index) =>
      plainCreate(`c${index}`, `c${index}.md`, [`c${(index + 1) % LIMIT}`]),
    );
    expect(new Set(rules(operations))).toEqual(new Set(['dependency_cycle']));
  });

  function folderJoin(chain: number, lastDependsOn: (tail: string) => string[]) {
    const first = create('first', 'new/one.md', {
      destination: {
        resource: { kind: 'path', path: 'new/one.md', parent: { kind: 'new_folder', path: 'new' } },
        predicate: 'absent',
        expected: snapshot('absent'),
      },
      effects: { createsFolders: ['new'] },
    });
    const links = Array.from({ length: chain }, (_, index) =>
      plainCreate(`x${index}`, `x${index}.md`, [index === 0 ? 'first' : `x${index - 1}`]),
    );
    const last = create('last', 'new/two.md', {
      dependsOn: lastDependsOn(`x${chain - 1}`),
      destination: {
        resource: { kind: 'path', path: 'new/two.md', parent: { kind: 'new_folder', path: 'new' } },
        predicate: 'absent',
        expected: snapshot('absent'),
      },
      effects: { createsFolders: ['new'] },
    });
    return [first, ...links, last];
  }

  test('orders two writes to one resource through a long dependency path', () => {
    expect(rules(folderJoin(LIMIT - 2, (tail) => [tail]))).toEqual([]);
  });

  test('refuses an unprovable long dependency path but accepts a direct dependency within any budget', () => {
    const indirect = prepareFolderSyncManifest(
      folderJoin(64, (tail) => [tail]),
      { reachabilityBudget: 8 },
    );
    expect(indirect.ok).toBe(false);
    if (indirect.ok) return;
    expect(indirect.problems).toEqual([
      expect.objectContaining({
        rule: 'overlapping_writes',
        operationId: 'last',
        detail: expect.stringContaining('List first in dependsOn'),
      }),
    ]);
    expect(
      prepareFolderSyncManifest(
        folderJoin(64, (tail) => [tail, 'first']),
        {
          reachabilityBudget: 0,
        },
      ).ok,
    ).toBe(true);
  });
});

describe('prepareFolderSyncManifest problem limit', () => {
  const PER_OPERATION = FOLDER_SYNC_LIMITS.dependenciesPerOperation;

  function unknownDependencies(count: number): FolderSyncOperation[] {
    return Array.from({ length: Math.ceil(count / PER_OPERATION) }, (_, index) =>
      create(`op${index}`, `op${index}.md`, {
        dependsOn: Array.from(
          { length: Math.min(PER_OPERATION, count - index * PER_OPERATION) },
          (_, slot) => `missing-${index}-${slot}`,
        ),
      }),
    );
  }

  function problemsOf(operations: FolderSyncOperation[]) {
    const prepared = prepareFolderSyncManifest(operations);
    expect(prepared.ok).toBe(false);
    return prepared.ok ? [] : prepared.problems;
  }

  test('lists every problem when there are as many as the limit', () => {
    const found = problemsOf(unknownDependencies(FOLDER_SYNC_LIMITS.manifestProblems));
    expect(found).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
    expect(new Set(found.map(({ rule }) => rule))).toEqual(new Set(['unknown_dependency']));
  });

  test('lists only the first problems found past the limit', () => {
    const atLimit = problemsOf(unknownDependencies(FOLDER_SYNC_LIMITS.manifestProblems));
    expect(problemsOf(unknownDependencies(FOLDER_SYNC_LIMITS.manifestProblems + 1))).toEqual(
      atLimit,
    );
  });

  test('lists at most the limit of operations that share an operation ID', () => {
    const found = problemsOf(
      Array.from({ length: FOLDER_SYNC_LIMITS.manifestProblems + 2 }, (_, index) =>
        create('same', `same-${index}.md`),
      ),
    );
    expect(found).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
    expect(new Set(found.map(({ rule }) => rule))).toEqual(new Set(['duplicate_operation']));
  });

  test('answers within the limit for a manifest at the batch and dependency limits', () => {
    const found = problemsOf(
      unknownDependencies(FOLDER_SYNC_LIMITS.operationsPerBatch * PER_OPERATION),
    );
    expect(found).toHaveLength(FOLDER_SYNC_LIMITS.manifestProblems);
  });
});

test('the registration hash binds the incarnation, review and manifest', () => {
  const identity = {
    incarnationId: ITEM,
    reviewId: 'review',
    reviewRevision: 1,
    safetyGeneration: 2,
    policyVersion: 1,
    manifestHash: DIGEST,
  };
  const hash = folderSyncRegistrationHash(identity);
  expect(folderSyncRegistrationHash({ ...identity })).toBe(hash);
  for (const changed of [
    { incarnationId: OTHER },
    { reviewId: 'other' },
    { reviewRevision: 2 },
    { safetyGeneration: 3 },
    { policyVersion: 2 },
    { manifestHash: `sha256:${'b'.repeat(64)}` },
  ])
    expect(folderSyncRegistrationHash({ ...identity, ...changed })).not.toBe(hash);
});

const PUBLISHED_GUARD_RESOURCE_KINDS = FolderSyncGuardResourceSchema.options.flatMap(
  ({ shape: { kind } }): string[] => (kind instanceof z.ZodEnum ? kind.options : [...kind.values]),
);

function uuid(n: number): string {
  return `0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d3${String(n).padStart(3, '0')}`;
}

function existing(n: number, kind: 'document' | 'asset', path: string) {
  return { path, item: { resource: { kind, itemId: uuid(n) }, expected: snapshot('v0') } };
}

function absentAt(path: string, parent: object = root) {
  return {
    resource: { kind: 'path', path, parent },
    predicate: 'absent',
    expected: snapshot('absent'),
  };
}

function occupiedAt(path: string) {
  return { resource: { kind: 'path', path, parent: root }, expected: snapshot('occupied') };
}

const ASSET_CONTENT = { digest: DIGEST, length: 4, contentType: 'image/png' };
const DOCUMENT_CONTENT = { digest: DIGEST, length: 4 };

const OPERATION_OF_EVERY_KIND: readonly unknown[] = [
  {
    kind: 'document_create',
    path: 'new/page.md',
    destination: absentAt('new/page.md', { kind: 'new_folder', path: 'new' }),
    effects: { createsFolders: ['new'] },
    content: DOCUMENT_CONTENT,
  },
  { kind: 'document_update', ...existing(1, 'document', 'edit.md'), content: DOCUMENT_CONTENT },
  {
    kind: 'document_rename',
    fromPath: 'from.md',
    toPath: 'to.md',
    item: existing(2, 'document', 'from.md').item,
    destination: absentAt('to.md'),
    effects: { createsFolders: [] },
  },
  { kind: 'document_delete', ...existing(3, 'document', 'gone.md') },
  {
    kind: 'asset_create',
    path: 'new.png',
    destination: absentAt('new.png'),
    effects: { createsFolders: [] },
    content: ASSET_CONTENT,
  },
  { kind: 'asset_update', ...existing(4, 'asset', 'edit.png'), content: ASSET_CONTENT },
  {
    kind: 'asset_rename',
    fromPath: 'from.png',
    toPath: 'to.png',
    item: existing(5, 'asset', 'from.png').item,
    destination: absentAt('to.png'),
    effects: { createsFolders: [] },
  },
  { kind: 'asset_delete', ...existing(6, 'asset', 'gone.png') },
  {
    kind: 'symlink_create',
    path: 'link',
    destination: absentAt('link'),
    effects: { createsFolders: [] },
    target: 'to.md',
  },
  { kind: 'symlink_delete', path: 'old-link', target: 'edit.md', symlink: occupiedAt('old-link') },
  { kind: 'folder_delete', path: 'empty', folder: occupiedAt('empty') },
  { kind: 'document_mode', ...existing(7, 'document', 'run.md'), executable: true },
];

test('every resource a manifest produces has a kind the published guard resource names', () => {
  const prepared = prepareFolderSyncManifest(
    OPERATION_OF_EVERY_KIND.map((fields, index) =>
      operation({ operationId: `op-${index}`, dependsOn: [], guards: [], ...(fields as object) }),
    ),
  );
  expect(prepared.ok).toBe(true);
  if (!prepared.ok) return;
  expect(prepared.manifest.operations.map(({ kind }) => kind).sort()).toEqual(
    [...FOLDER_SYNC_OPERATION_KINDS].sort(),
  );
  const producedKinds = new Set(
    prepared.manifest.operations.flatMap(({ produced }) =>
      produced.map((key) => key.slice(0, key.indexOf(':'))),
    ),
  );
  expect([...producedKinds].sort()).toEqual(['asset', 'document', 'path']);
  expect([...PUBLISHED_GUARD_RESOURCE_KINDS].sort()).toEqual([
    'asset',
    'document',
    'path',
    'references',
  ]);
});

test('a staged page hashes as released builds hashed its operations in the hyphenated spellings', () => {
  const spelled = (kind: string, after: string, newFolder: string) => ({
    operationId: 'move',
    kind,
    dependsOn: ['first'],
    guards: [],
    fromPath: 'a.md',
    toPath: 'new/a.md',
    item: {
      resource: { kind: 'document', itemId: ITEM },
      expected: { kind: after, operationId: 'first' },
    },
    destination: {
      resource: { kind: 'path', path: 'new/a.md', parent: { kind: newFolder, path: 'new' } },
      predicate: 'absent',
      expected: snapshot('absent'),
    },
    effects: { createsFolders: ['new'] },
  });
  const released = spelled('document-rename', 'afterOperation', 'new-folder');
  expect(
    folderSyncPageHash([operation(spelled('document_rename', 'after_operation', 'new_folder'))]),
  ).toBe(
    `sha256:${createHash('sha256')
      .update(folderSyncCanonicalJson({ protocol: 1, page: [released] }))
      .digest('hex')}`,
  );
});
