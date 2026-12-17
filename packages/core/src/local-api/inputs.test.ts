import { describe, expect, test } from 'vitest';
import type { z } from 'zod';
import { brainKey, DeviceBrainIdSchema } from '../names/index.ts';
import { DOCUMENT_REFRESH_MAX_DOCS } from '../schemas/api/document-read.ts';
import { localApiContract } from './contract.ts';

function accepts(procedure: { '~orpc': { inputSchemas?: readonly unknown[] } }, input: unknown) {
  let value = input;
  for (const schema of (procedure['~orpc'].inputSchemas ?? []) as z.ZodType[]) {
    const parsed = schema.safeParse(value);
    if (!parsed.success) return false;
    value = parsed.data;
  }
  return true;
}

test('only the device host needs a brain ID for the same skill move', () => {
  const move = { name: 'notes', fromScope: 'brain', toScope: 'global', toName: 'field-notes' };
  const selected = { ...move, brainId: '7c1f0f0e-52a4-4a5e-9d3b-0a4f7b1c2d3e' };
  const server = localApiContract.skills.moveScope;
  const device = localApiContract.device.skills.moveScope;
  expect(accepts(server, move)).toBe(true);
  expect(accepts(server, selected)).toBe(false);
  expect(accepts(device, selected)).toBe(true);
  expect(accepts(device, move)).toBe(false);
});

describe('document notice and refresh inputs', () => {
  test('dismiss requires a document path and a notice id, and refuses any other field', () => {
    const { dismiss } = localApiContract.docNotices;
    expect(accepts(dismiss, { path: 'notes.md', id: 'n-1' })).toBe(true);
    expect(accepts(dismiss, { path: 'notes.md' })).toBe(false);
    expect(accepts(dismiss, { path: '', id: 'n-1' })).toBe(false);
    expect(accepts(dismiss, { path: 'notes.md', id: 'n-1', agentId: 'a' })).toBe(false);
  });

  test('refresh takes between one and the batch limit of document paths, and refuses any other field', () => {
    const { refresh } = localApiContract.documents;
    const names = (count: number) => Array.from({ length: count }, (_, i) => `doc-${i}.md`);
    expect(accepts(refresh, { paths: names(1) })).toBe(true);
    expect(accepts(refresh, { paths: names(DOCUMENT_REFRESH_MAX_DOCS) })).toBe(true);
    expect(accepts(refresh, { paths: [] })).toBe(false);
    expect(accepts(refresh, { paths: names(DOCUMENT_REFRESH_MAX_DOCS + 1) })).toBe(false);
    expect(accepts(refresh, { paths: names(1), trigger: 'focus' })).toBe(false);
  });
});

describe('a Files tree sort order change on this computer', () => {
  const update = localApiContract.device.brains.settings.update;
  const change = (order: string) => ({
    params: {
      brainKey: brainKey({
        host: 'device',
        brainId: DeviceBrainIdSchema.parse('brn_01jcx3r7m8e9fq2v5w6yz0abcd'),
      }),
    },
    body: { set: { 'files.sortOrder': order } },
  });

  test('the published parser refuses a sort order no release has spelled', () => {
    expect(accepts(update, change('FilesFirst'))).toBe(false);
    expect(accepts(update, change('files first'))).toBe(false);
  });
});
