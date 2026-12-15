import type { beforeSyncPayload } from '@hocuspocus/server';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  createPagesOnFirstEdit,
  type FirstEditCreateResult,
  isForeignLineageRefusal,
} from './first-edit-pages.ts';
import { UnregisteredDocumentEditError } from './providers.ts';

const writer = { actor: 'principal-person', session: 'tab-1' };

function typedFrame(readOnly: boolean, lineageEpoch?: string): beforeSyncPayload {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, 'typed into a page that does not exist yet');
    if (lineageEpoch !== undefined) doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, lineageEpoch);
    return {
      documentName: 'notes/new.md',
      connection: { readOnly },
      payload: Y.encodeStateAsUpdate(doc),
    } as unknown as beforeSyncPayload;
  } finally {
    doc.destroy();
  }
}

function firstEditHook(refusals: UnregisteredDocumentEditError[], created: FirstEditCreateResult) {
  const create = vi.fn(async () => created);
  const hook = createPagesOnFirstEdit(
    async () => {
      const refusal = refusals.shift();
      if (refusal) throw refusal;
    },
    create,
    { error: () => {}, warn: () => {} },
  );
  return { hook, create };
}

test('a read-only first edit is refused with its own unregistered-edit error, unchanged', async () => {
  const refusal = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const { hook, create } = firstEditHook([refusal], { ok: true });

  await expect(hook(typedFrame(true))).rejects.toBe(refusal);
  expect(create).not.toHaveBeenCalled();
});

test('a first edit whose page cannot be created is refused with its own unregistered-edit error, unchanged', async () => {
  const refusal = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const { hook, create } = firstEditHook([refusal], { ok: false, reason: 'outside-scope' });

  await expect(hook(typedFrame(false))).rejects.toBe(refusal);
  expect(create).toHaveBeenCalledOnce();
});

test('a first edit still unregistered after its page was created is refused with the retry error, unchanged', async () => {
  const first = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const retry = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const { hook, create } = firstEditHook([first, retry], { ok: true });

  await expect(hook(typedFrame(false))).rejects.toBe(retry);
  expect(create).toHaveBeenCalledOnce();
});

test("a first edit carrying another page's lineage is refused with its own error, marked as a foreign-lineage refusal", async () => {
  const refusal = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const { hook, create } = firstEditHook([refusal], { ok: true });

  await expect(hook(typedFrame(false, 'epoch-of-another-page'))).rejects.toBe(refusal);
  expect(create).not.toHaveBeenCalled();
  expect(isForeignLineageRefusal(refusal)).toBe(true);
});

test('no other first-edit refusal is marked as a foreign-lineage refusal', async () => {
  const readOnly = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  const uncreatable = new UnregisteredDocumentEditError(storedDocumentPath('notes/new.md'), writer);
  await expect(firstEditHook([readOnly], { ok: true }).hook(typedFrame(true))).rejects.toBe(
    readOnly,
  );
  await expect(
    firstEditHook([uncreatable], { ok: false, reason: 'outside-scope' }).hook(typedFrame(false)),
  ).rejects.toBe(uncreatable);

  expect(isForeignLineageRefusal(readOnly)).toBe(false);
  expect(isForeignLineageRefusal(uncreatable)).toBe(false);
  expect(isForeignLineageRefusal(new Error('notes/new'))).toBe(false);
});
