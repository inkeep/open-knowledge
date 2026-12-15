import { Hocuspocus } from '@hocuspocus/server';
import { afterEach, describe, expect, it } from 'vitest';
import { forceUnloadCurrentDocument } from './forced-unload.ts';

const instances: Hocuspocus[] = [];

afterEach(async () => {
  for (const hocuspocus of instances.splice(0)) {
    await Promise.allSettled(
      [...hocuspocus.documents.values()].map((document) =>
        forceUnloadCurrentDocument(hocuspocus, document),
      ),
    );
  }
});

function collaboration(): Hocuspocus {
  const hocuspocus = new Hocuspocus({ quiet: true });
  instances.push(hocuspocus);
  return hocuspocus;
}

async function loaded(hocuspocus: Hocuspocus, name: string) {
  await hocuspocus.openDirectConnection(name);
  const document = hocuspocus.documents.get(name);
  if (!document) throw new Error(`${name} did not load`);
  return document;
}

describe('forceUnloadCurrentDocument', () => {
  it('unloads a document a direct connection still holds, which a plain unload leaves loaded', async () => {
    const hocuspocus = collaboration();
    const document = await loaded(hocuspocus, 'held');

    await hocuspocus.unloadDocument(document);
    expect(hocuspocus.documents.get('held')).toBe(document);

    await forceUnloadCurrentDocument(hocuspocus, document);
    expect(hocuspocus.documents.has('held')).toBe(false);
  });

  it('leaves every other document to the ordinary unload rule', async () => {
    const hocuspocus = collaboration();
    const forced = await loaded(hocuspocus, 'forced');
    const other = await loaded(hocuspocus, 'other');

    await forceUnloadCurrentDocument(hocuspocus, forced);
    await hocuspocus.unloadDocument(other);

    expect(hocuspocus.documents.get('other')).toBe(other);
    expect(hocuspocus.shouldUnloadDocument(other)).toBe(false);
  });

  it('does not unload a newer document that took the name while the unload waited', async () => {
    const hocuspocus = collaboration();
    const stale = await loaded(hocuspocus, 'reused');
    hocuspocus.documents.delete('reused');
    const current = await loaded(hocuspocus, 'reused');

    await forceUnloadCurrentDocument(hocuspocus, stale);

    expect(hocuspocus.documents.get('reused')).toBe(current);
  });
});
