import { Document, Hocuspocus, type onStoreDocumentPayload } from '@hocuspocus/server';
import { expect, test, vi } from 'vitest';
import { type HostOwnedDocuments, routeHostOwnedDocuments } from './host-owned-documents.ts';

test('owned skill documents reach the host and ordinary documents reach content storage', async () => {
  const storeContent = vi.fn();
  const storeSkill = vi.fn();
  const skillName = '__extskill__/handy';
  const host: HostOwnedDocuments = {
    owns: (name) => name === skillName,
    extension: { onStoreDocument: storeSkill },
  };
  const routed = routeHostOwnedDocuments({ extension: { onStoreDocument: storeContent } }, host);
  const instance = new Hocuspocus({ extensions: [routed.extension] });
  const skill = new Document(skillName);
  const ordinary = new Document('notes/welcome');
  const payload = (document: Document): onStoreDocumentPayload => ({
    document,
    documentName: document.name,
    instance,
    clientsCount: 0,
    lastContext: {},
    lastTransactionOrigin: undefined,
  });

  try {
    await instance.hooks('onStoreDocument', payload(skill));
    await instance.hooks('onStoreDocument', payload(ordinary));

    expect(storeSkill).toHaveBeenCalledExactlyOnceWith(payload(skill));
    expect(storeContent).toHaveBeenCalledExactlyOnceWith(payload(ordinary));
  } finally {
    skill.destroy();
    ordinary.destroy();
  }
});
