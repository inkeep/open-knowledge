import type { Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { BrainBusyError } from '../brain-work-budget.ts';
import {
  createDocumentReadService,
  type DocReadOutcomeCounts,
  type ReadDocResult,
} from './document-read-service.ts';
import type {
  CollaborationPersistence,
  DocRegistry,
  ResidentLifetimes,
  SeedStrategy,
  StoredHeadResult,
} from './providers.ts';

function storedHeads(
  heads: Record<string, string>,
  seedStrategy: SeedStrategy = 'store-binary-is-identity',
): CollaborationPersistence {
  const byName = new Map(Object.entries(heads));
  return {
    seedStrategy,
    readStoredHead: async (documentPath: DocumentPath): Promise<StoredHeadResult> => {
      const content = byName.get(documentPath);
      return content === undefined ? { ok: false, reason: 'not-found' } : { ok: true, content };
    },
  } as unknown as CollaborationPersistence;
}

function fakeHocuspocus(documents: Map<DocumentPath, Y.Doc>): Hocuspocus {
  return { documents } as unknown as Hocuspocus;
}

function fakeRegistry(members: Iterable<DocumentPath>): DocRegistry {
  const set = new Set(members);
  return {
    idForPath: (name: DocumentPath) => (set.has(name) ? `id-${name}` : undefined),
  } as unknown as DocRegistry;
}

function loadedDoc(source: string, lifecycle?: { status: string; reason: string }): Y.Doc {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, source);
  if (lifecycle) {
    const map = doc.getMap('lifecycle');
    map.set('status', lifecycle.status);
    map.set('reason', lifecycle.reason);
  }
  return doc;
}

interface Legs {
  documents?: Map<DocumentPath, Y.Doc>;
  members?: Iterable<DocumentPath>;
  registry?: DocRegistry;
  conflicts?: readonly { readonly file: string }[];
  persistence?: CollaborationPersistence;
}

function serviceOver(legs: Legs) {
  return createDocumentReadService({
    hocuspocus: fakeHocuspocus(legs.documents ?? new Map()),
    docRegistry: legs.registry ?? fakeRegistry(legs.members ?? []),
    collaborationPersistence: legs.persistence ?? storedHeads({}),
    lifecycleOf: (document, name) => {
      const mapStatus = document?.getMap('lifecycle').get('status');
      if (mapStatus === 'deleted-upstream' || mapStatus === 'renamed') {
        return { status: mapStatus, reason: '' };
      }
      return legs.conflicts?.some((entry) => entry.file === name)
        ? { status: 'conflict', reason: 'conflict-markers' }
        : null;
    },
  });
}

describe('DocumentReadService — composition over the seam legs', () => {
  test('a loaded document answers from its live source text', async () => {
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), loadedDoc('# Live body\n')]]),
    });
    const result: ReadDocResult = await service.readDoc(storedDocumentPath('alpha.md'));
    expect(result).toEqual({ ok: true, content: '# Live body\n', lifecycle: null });
    expect(service.counts().hitLoaded).toBe(1);
  });

  test('a loaded document surfaces its lifecycle badge', async () => {
    const doc = loadedDoc('# body\n');
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), doc]]),
      conflicts: [{ file: 'alpha.md' }],
    });
    const result = await service.readDoc(storedDocumentPath('alpha.md'));
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.lifecycle).toEqual({ status: 'conflict', reason: 'conflict-markers' });
  });

  test('an unloaded document answers from the provider stored head', async () => {
    const service = serviceOver({
      persistence: storedHeads({ 'beta.md': '# Beta\n\nstored body\n' }),
      members: [storedDocumentPath('beta.md')],
    });
    const result = await service.readDoc(storedDocumentPath('beta.md'));
    expect(result).toEqual({
      ok: true,
      content: '# Beta\n\nstored body\n',
      lifecycle: null,
    });
    expect(service.counts().hitStored).toBe(1);
  });

  test('an unloaded document answers with the ledger version its stored head was read at', async () => {
    const persistence = {
      seedStrategy: 'store-binary-is-identity',
      readStoredHead: async (): Promise<StoredHeadResult> => ({
        ok: true,
        content: '# Beta\n',
        version: { epoch: 'e1', seq: 4 },
      }),
    } as unknown as CollaborationPersistence;
    const service = serviceOver({ persistence, members: [storedDocumentPath('beta.md')] });

    expect(await service.readDoc(storedDocumentPath('beta.md'))).toEqual({
      ok: true,
      content: '# Beta\n',
      lifecycle: null,
      version: { epoch: 'e1', seq: 4 },
    });
  });

  test('an unloaded conflicted document keeps its conflict badge', async () => {
    const service = serviceOver({
      persistence: storedHeads({ 'gamma.md': '# Gamma\n' }),
      conflicts: [{ file: 'gamma.md' }],
    });
    const result = await service.readDoc(storedDocumentPath('gamma.md'));
    expect(result.ok).toBe(true);
    if (result.ok)
      expect(result.lifecycle).toEqual({ status: 'conflict', reason: 'conflict-markers' });
  });

  test('an unloaded document with no conflict has no lifecycle', async () => {
    const service = serviceOver({ persistence: storedHeads({ 'delta.md': '# Delta\n' }) });
    const result = await service.readDoc(storedDocumentPath('delta.md'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.lifecycle).toBeNull();
  });

  test('an absent name is not-found, never a throw', async () => {
    const service = serviceOver({ persistence: storedHeads({}) });
    expect(await service.readDoc(storedDocumentPath('ghost.md'))).toEqual({
      ok: false,
      reason: 'not-found',
    });
    expect(service.counts().notFound).toBe(1);
  });

  test('a storage fault propagates and is never masked as absence', async () => {
    const fault = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    const persistence = {
      seedStrategy: 'store-binary-is-identity',
      readStoredHead: async (): Promise<StoredHeadResult> => {
        throw fault;
      },
    } as unknown as CollaborationPersistence;
    const service = serviceOver({ persistence });
    await expect(service.readDoc(storedDocumentPath('weird.md'))).rejects.toBe(fault);
    expect(service.counts().notFound).toBe(0);
  });

  test('exists affirms a loaded document the registry has not indexed yet', async () => {
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('orphan.md'), loadedDoc('# Orphan\n')]]),
    });
    expect(service.exists(storedDocumentPath('orphan.md'))).toBe(true);
    const result = await service.readDoc(storedDocumentPath('orphan.md'));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.content).toBe('# Orphan\n');
  });

  test('exists affirms an unloaded registry member', () => {
    const service = serviceOver({ members: [storedDocumentPath('indexed.md')] });
    expect(service.exists(storedDocumentPath('indexed.md'))).toBe(true);
  });

  test('exists denies a name in neither the live map nor the registry', () => {
    const service = serviceOver({});
    expect(service.exists(storedDocumentPath('nobody.md'))).toBe(false);
  });

  test('the outcome counts snapshot reflects each leg and the profile', async () => {
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('live.md'), loadedDoc('# Live\n')]]),
      persistence: storedHeads({ 'stored.md': '# Stored\n' }, 'file-is-truth'),
    });
    await service.readDoc(storedDocumentPath('live.md'));
    await service.readDoc(storedDocumentPath('stored.md'));
    await service.readDoc(storedDocumentPath('missing.md'));
    const snapshot: DocReadOutcomeCounts = service.counts();
    expect(snapshot).toEqual({ hitLoaded: 1, hitStored: 1, notFound: 1, profile: 'local' });
  });

  test('a store-backed provider is reported as the cloud profile', () => {
    const persistence = {
      seedStrategy: 'store-binary-is-identity',
      readStoredHead: async (): Promise<StoredHeadResult> => ({ ok: false, reason: 'not-found' }),
    } as unknown as CollaborationPersistence;
    const service = serviceOver({ persistence });
    expect(service.counts().profile).toBe('cloud');
  });
});

function lifetimesOf(kind: 'current' | 'ended' | 'first-edit' | 'invalid'): ResidentLifetimes {
  return {
    binding: () =>
      kind === 'first-edit'
        ? ({ kind: 'first-edit' } as const)
        : kind === 'invalid'
          ? ({ kind: 'invalid' } as const)
          : ({ kind, lifetime: { docId: `id-alpha`, epoch: 'e1' } } as const),
    isRetired: () => kind === 'ended',
    retire: () => {},
  } as unknown as ResidentLifetimes;
}

function persistenceOver(lifetimes: ResidentLifetimes): CollaborationPersistence {
  return {
    seedStrategy: 'store-binary-is-identity',
    readStoredHead: async (): Promise<StoredHeadResult> => ({ ok: false, reason: 'not-found' }),
    residentLifetimes: lifetimes,
  } as unknown as CollaborationPersistence;
}

function storedOver(
  lifetimes: ResidentLifetimes,
  content: string,
  version?: { epoch: string; seq: number },
): { persistence: CollaborationPersistence; readStoredHead: ReturnType<typeof vi.fn> } {
  const readStoredHead = vi.fn(
    async (): Promise<StoredHeadResult> => ({
      ok: true,
      content,
      ...(version === undefined ? {} : { version }),
    }),
  );
  return {
    persistence: {
      seedStrategy: 'store-binary-is-identity',
      readStoredHead,
      residentLifetimes: lifetimes,
    } as unknown as CollaborationPersistence,
    readStoredHead,
  };
}

describe('DocumentReadService — resident source selection', () => {
  test('a current resident answers from its live source text', async () => {
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), loadedDoc('# Live body\n')]]),
      members: [storedDocumentPath('alpha.md')],
      persistence: persistenceOver(lifetimesOf('current')),
    });
    expect(await service.readDoc(storedDocumentPath('alpha.md'))).toMatchObject({
      ok: true,
      content: '# Live body\n',
    });
    expect(service.counts().hitLoaded).toBe(1);
  });

  test('an ended resident answers from the stored head with its version once the name holds a replacement lifetime, never its bytes or marker', async () => {
    const documents = new Map([
      [
        storedDocumentPath('alpha.md'),
        loadedDoc('# Retired body\n', { status: 'deleted-upstream', reason: '' }),
      ],
    ]);
    const { persistence } = storedOver(lifetimesOf('ended'), '# Replacement body\n', {
      epoch: 'e2',
      seq: 7,
    });
    const service = serviceOver({
      documents,
      persistence,
      registry: { idForPath: () => 'id-alpha-next' } as unknown as DocRegistry,
    });
    expect(await service.readDoc(storedDocumentPath('alpha.md'))).toEqual({
      ok: true,
      content: '# Replacement body\n',
      lifecycle: null,
      version: { epoch: 'e2', seq: 7 },
    });
    expect(service.counts().hitLoaded).toBe(0);
    expect(service.counts().hitStored).toBe(1);
  });

  test('an ended resident answers from the stored head for the same document id with a new epoch too', async () => {
    const documents = new Map([
      [
        storedDocumentPath('alpha.md'),
        loadedDoc('# Retired body\n', { status: 'deleted-upstream', reason: '' }),
      ],
    ]);
    const { persistence } = storedOver(lifetimesOf('ended'), '# Replaced body\n', {
      epoch: 'e2',
      seq: 3,
    });
    const service = serviceOver({
      documents,
      persistence,
      registry: { idForPath: () => 'id-alpha' } as unknown as DocRegistry,
    });
    expect(await service.readDoc(storedDocumentPath('alpha.md'))).toMatchObject({
      ok: true,
      content: '# Replaced body\n',
      version: { epoch: 'e2', seq: 3 },
    });
  });

  test('an ended resident still serves the removal view while the name holds no lifetime', async () => {
    const documents = new Map([
      [
        storedDocumentPath('alpha.md'),
        loadedDoc('# Removed body\n', { status: 'deleted-upstream', reason: '' }),
      ],
    ]);
    const { persistence, readStoredHead } = storedOver(lifetimesOf('ended'), '# Older stored\n');
    const service = serviceOver({ documents, persistence });
    expect(await service.readDoc(storedDocumentPath('alpha.md'))).toMatchObject({
      ok: true,
      content: '# Removed body\n',
      lifecycle: { status: 'deleted-upstream' },
    });
    expect(readStoredHead).not.toHaveBeenCalled();
  });

  test('a first-edit resident serves its live bytes only while the name is unregistered', async () => {
    const unregistered = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), loadedDoc('# First edit\n')]]),
      persistence: persistenceOver(lifetimesOf('first-edit')),
    });
    expect(await unregistered.readDoc(storedDocumentPath('alpha.md'))).toMatchObject({
      ok: true,
      content: '# First edit\n',
    });

    const { persistence } = storedOver(lifetimesOf('first-edit'), '# Stored body\n');
    const registered = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), loadedDoc('# First edit\n')]]),
      members: [storedDocumentPath('alpha.md')],
      persistence,
    });
    expect(await registered.readDoc(storedDocumentPath('alpha.md'))).toMatchObject({
      ok: true,
      content: '# Stored body\n',
    });
  });

  for (const registered of [false, true])
    test(`an invalid resident refuses retryably ${registered ? 'with' : 'without'} a current name lifetime and never falls back to stored bytes`, async () => {
      const { persistence, readStoredHead } = storedOver(lifetimesOf('invalid'), '# Stored body\n');
      const service = serviceOver({
        documents: new Map([[storedDocumentPath('alpha.md'), loadedDoc('# Unproven body\n')]]),
        ...(registered ? { members: [storedDocumentPath('alpha.md')] } : {}),
        persistence,
      });
      await expect(service.readDoc(storedDocumentPath('alpha.md'))).rejects.toBeInstanceOf(
        BrainBusyError,
      );
      expect(readStoredHead).not.toHaveBeenCalled();
    });

  test('a destroyed resident refuses retryably instead of answering from its bytes', async () => {
    const destroyed = loadedDoc('# Gone\n');
    destroyed.destroy();
    const service = serviceOver({
      documents: new Map([[storedDocumentPath('alpha.md'), destroyed]]),
      persistence: persistenceOver(lifetimesOf('current')),
    });
    await expect(service.readDoc(storedDocumentPath('alpha.md'))).rejects.toBeInstanceOf(
      BrainBusyError,
    );
  });
});
