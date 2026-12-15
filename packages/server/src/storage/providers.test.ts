import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, it } from 'vitest';
import { parseDocId } from './doc-id.ts';
import { type ResidentDocuments, unloadResidents } from './providers.ts';

const a = storedDocumentPath('a.md');
const b = storedDocumentPath('b.md');
const c = storedDocumentPath('c.md');

function residentsFailingOn(failing: ReadonlySet<string>) {
  const attempted: string[] = [];
  const residents: ResidentDocuments = {
    open: async () => undefined,
    unload: async (name) => {
      attempted.push(name);
      if (failing.has(name)) throw new Error(`unload ${name} failed`);
    },
  };
  return { attempted, residents };
}

describe('unloadResidents', () => {
  it('attempts every name after a failure and names the documents that failed', async () => {
    const { attempted, residents } = residentsFailingOn(new Set([a, c]));
    const failure = await unloadResidents(residents, [a, b, c]).catch((error: unknown) => error);
    expect(attempted).toEqual([a, b, c]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toBe('Unloading open documents failed: a.md, c.md');
    expect((failure as AggregateError).errors.map((error) => (error as Error).message)).toEqual([
      'unload a.md failed',
      'unload c.md failed',
    ]);
  });

  it('resolves once every document unloads', async () => {
    const { attempted, residents } = residentsFailingOn(new Set());
    await expect(unloadResidents(residents, [a, b])).resolves.toBeUndefined();
    expect(attempted).toEqual([a, b]);
  });

  it('unloads each name alone when no exact lifetimes are given', async () => {
    const calls: unknown[][] = [];
    const residents: ResidentDocuments = {
      open: async () => undefined,
      unload: async (...args) => {
        calls.push(args);
      },
    };
    await unloadResidents(residents, [a, b]);
    expect(calls).toEqual([[a], [b]]);
  });

  it('unloads each exact target with the lifetime it names instead of whatever holds the name', async () => {
    const calls: unknown[][] = [];
    const residents: ResidentDocuments = {
      open: async () => undefined,
      unload: async (...args) => {
        calls.push(args);
      },
    };
    const docId = parseDocId('id-a');
    await unloadResidents(residents, [{ name: a, docId, epoch: 'e1' }]);
    expect(calls).toEqual([[a, undefined, { docId, epoch: 'e1' }]]);
  });

  it('unloads a name that carries no lifetime alongside the exact targets, never dropping it', async () => {
    const calls: unknown[][] = [];
    const residents: ResidentDocuments = {
      open: async () => undefined,
      unload: async (...args) => {
        calls.push(args);
      },
    };
    const docId = parseDocId('id-a');
    await unloadResidents(residents, [{ name: a, docId, epoch: 'e1' }, b]);
    expect(calls).toEqual([[a, undefined, { docId, epoch: 'e1' }], [b]]);
  });
});
