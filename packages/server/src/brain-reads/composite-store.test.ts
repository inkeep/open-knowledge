import type { DocumentMetadataResult } from '@inkeep/openknowledge-core/brain-reads';
import { describe, expect, it } from 'vitest';
import { createCompositeBrainReadStore } from './composite-store.ts';

const persisted = { epoch: 'e1', seq: 5 };
const mirrored = { epoch: 'e1', seq: 4 };

function setup(
  options: {
    copy?: Record<string, string>;
    mirror?: boolean;
    catchUp?: boolean;
    replica?: boolean;
  } = {},
) {
  const calls: string[] = [];
  const metadata: DocumentMetadataResult = {
    status: 'ok',
    documentId: 'doc',
    path: 'doc.md',
    persistedVersion: persisted,
    mirror: options.mirror === false ? null : { version: mirrored, sizeBytes: 4 },
  };
  const store = createCompositeBrainReadStore({
    authority: {
      async metadata(documentIds) {
        calls.push(`metadata:${documentIds.join(',')}`);
        return documentIds.map((documentId) =>
          documentId === 'doc' ? metadata : { status: 'not-found' as const, documentId },
        );
      },
    },
    ...(options.replica
      ? {
          replica: {
            async metadata(documentIds: string[]) {
              calls.push(`replica:${documentIds.join(',')}`);
              return documentIds.map((documentId) =>
                documentId === 'doc' ? metadata : { status: 'not-found' as const, documentId },
              );
            },
          },
        }
      : {}),
    listing: {
      async catalog() {
        calls.push('catalog');
        return { revision: 'r1', entries: [] };
      },
      async candidates(input) {
        calls.push('candidates');
        return { revision: input.revision, documentIds: ['doc'] };
      },
    },
    copy: {
      async read(documentId, version) {
        calls.push(`copy:${version.epoch}:${version.seq}`);
        return options.copy?.[`${documentId}@${version.seq}`];
      },
    },
    ...(options.catchUp
      ? {
          async catchUp(documentId: string, version: { epoch: string; seq: number }) {
            calls.push(`catchUp:${version.seq}`);
            options.copy = { ...options.copy, [`${documentId}@${version.seq}`]: 'caught up' };
          },
        }
      : {}),
    async fallback(request) {
      calls.push(`fallback:${request.source}:${request.version?.seq}`);
      return { status: 'ok', text: 'rebuilt', version: request.version ?? persisted };
    },
  });
  return { store, calls };
}

describe('createCompositeBrainReadStore', () => {
  it('serves text from the copy when it holds the version the authority names', async () => {
    const { store, calls } = setup({ copy: { 'doc@5': 'local' } });
    expect(await store.read({ documentId: 'doc', source: 'persisted' })).toEqual({
      status: 'ok',
      text: 'local',
      version: persisted,
    });
    expect(calls).toEqual(['metadata:doc', 'copy:e1:5']);
  });

  it('serves the mirror at the mirrored version', async () => {
    const { store } = setup({ copy: { 'doc@4': 'mirror text' } });
    expect(await store.read({ documentId: 'doc', source: 'mirror' })).toEqual({
      status: 'ok',
      text: 'mirror text',
      version: mirrored,
    });
  });

  it('falls back for a persisted version the copy does not hold', async () => {
    const { store, calls } = setup();
    expect(await store.read({ documentId: 'doc', source: 'persisted' })).toEqual({
      status: 'ok',
      text: 'rebuilt',
      version: persisted,
    });
    expect(calls).toEqual(['metadata:doc', 'copy:e1:5', 'fallback:persisted:5']);
  });

  it('reports the mirror unavailable instead of falling back', async () => {
    const behind = setup();
    expect(await behind.store.read({ documentId: 'doc', source: 'mirror' })).toEqual({
      status: 'mirror-unavailable',
    });
    expect(behind.calls).not.toContain(expect.stringMatching(/^fallback/));
    const none = setup({ mirror: false });
    expect(await none.store.read({ documentId: 'doc', source: 'mirror' })).toEqual({
      status: 'mirror-unavailable',
    });
  });

  it('refuses versions the authority cannot vouch for', async () => {
    const { store, calls } = setup({ copy: { 'doc@9': 'future' } });
    for (const version of [
      { epoch: 'e0', seq: 1 },
      { epoch: 'e1', seq: 9 },
    ])
      expect(await store.read({ documentId: 'doc', source: 'persisted', version })).toEqual({
        status: 'version-unavailable',
        requestedVersion: version,
        currentVersion: persisted,
      });
    expect(calls.filter((call) => call.startsWith('copy'))).toEqual([]);
  });

  it('serves an older version of the current epoch from the copy or the fallback', async () => {
    const { store, calls } = setup({ copy: { 'doc@3': 'older' } });
    const version = { epoch: 'e1', seq: 3 };
    expect(await store.read({ documentId: 'doc', source: 'persisted', version })).toEqual({
      status: 'ok',
      text: 'older',
      version,
    });
    expect(
      await store.read({
        documentId: 'doc',
        source: 'persisted',
        version: { epoch: 'e1', seq: 2 },
      }),
    ).toMatchObject({ status: 'ok', text: 'rebuilt' });
    expect(calls).toContain('fallback:persisted:2');
  });

  it('reports unknown documents as not found', async () => {
    const { store } = setup();
    expect(await store.read({ documentId: 'missing', source: 'persisted' })).toEqual({
      status: 'not-found',
    });
  });

  it('lists and finds candidates through the listing and asks the authority only for metadata', async () => {
    const { store, calls } = setup();
    await store.catalog();
    await store.metadata(['doc']);
    await store.candidates({ texts: ['x'], revision: 'r1', documentIds: ['doc'] });
    expect(calls).toEqual(['catalog', 'metadata:doc', 'candidates']);
  });

  it('asks the authority once for a prefetched batch', async () => {
    const { store, calls } = setup({ copy: { 'doc@5': 'local' } });
    const batch = (await store.prefetch?.(['doc', 'missing'])) ?? store;
    await batch.read({ documentId: 'doc', source: 'persisted' });
    await batch.read({ documentId: 'missing', source: 'persisted' });
    await batch.read({ documentId: 'doc', source: 'persisted' });
    expect(calls.filter((call) => call.startsWith('metadata'))).toEqual(['metadata:doc,missing']);
  });

  it('takes mirror versions from the replica source and persisted versions from the authority, once per batch each', async () => {
    const { store, calls } = setup({
      copy: { 'doc@4': 'mirror', 'doc@5': 'local' },
      replica: true,
    });
    const batch = (await store.prefetch?.(['doc', 'missing'])) ?? store;
    await batch.read({ documentId: 'doc', source: 'mirror' });
    await batch.read({ documentId: 'missing', source: 'mirror' });
    expect(calls.filter((call) => !call.startsWith('copy'))).toEqual(['replica:doc,missing']);
    await batch.read({ documentId: 'doc', source: 'persisted' });
    await batch.read({ documentId: 'doc', source: 'persisted' });
    await store.read({ documentId: 'doc', source: 'mirror' });
    expect(calls.filter((call) => !call.startsWith('copy'))).toEqual([
      'replica:doc,missing',
      'metadata:doc,missing',
      'replica:doc',
    ]);
  });

  it('keeps each prefetch to the call that made it', async () => {
    const { store, calls } = setup({ copy: { 'doc@5': 'local' } });
    const first = (await store.prefetch?.(['doc', 'missing'])) ?? store;
    const second = (await store.prefetch?.(['other'])) ?? store;
    await first.read({ documentId: 'doc', source: 'persisted' });
    await first.read({ documentId: 'missing', source: 'persisted' });
    await second.read({ documentId: 'other', source: 'persisted' });
    await store.read({ documentId: 'doc', source: 'persisted' });
    expect(calls.filter((call) => call.startsWith('metadata'))).toEqual([
      'metadata:doc,missing',
      'metadata:other',
      'metadata:doc',
    ]);
  });

  it('lets the copy catch up before falling back or reporting the mirror unavailable', async () => {
    const persisted = setup({ catchUp: true });
    expect(await persisted.store.read({ documentId: 'doc', source: 'persisted' })).toEqual({
      status: 'ok',
      text: 'caught up',
      version: { epoch: 'e1', seq: 5 },
    });
    expect(persisted.calls).toEqual(['metadata:doc', 'copy:e1:5', 'catchUp:5', 'copy:e1:5']);
    const mirror = setup({ catchUp: true });
    expect(await mirror.store.read({ documentId: 'doc', source: 'mirror' })).toMatchObject({
      status: 'ok',
      text: 'caught up',
    });
  });
});
