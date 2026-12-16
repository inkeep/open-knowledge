import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from '../skill-bundles.ts';
import type { FolderNode } from '../storage/providers.ts';
import type { PageWrite } from './context.ts';
import { duplicateBrainPath } from './duplicate.ts';

test('a copy of a legacy asset reports the invalid character in its name', async () => {
  const write: PageWrite = {
    application: {
      docRegistry: { duplicateAssetRecord: async () => ({ ok: false, reason: 'invalid-name' }) },
      readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    } as unknown as BrainApplication,
    attribution: { actor: 'person', session: 's', summary: undefined },
    writerKey: 'person',
    requestId: 'request-1',
  };
  await expect(
    duplicateBrainPath(write, {
      kind: 'asset',
      path: 'what?.png',
      suppliedWriterId: undefined,
      expectedAssetId: 'ast_original',
    }),
  ).rejects.toMatchObject({
    problem: {
      status: 400,
      type: 'urn:openknowledge:error:invalid-request',
      title: expect.stringContaining('what?.png'),
    },
  });
});

test('an asset copy that names its asset by ID refuses when a document has taken that path, and copies nothing', async () => {
  const graph: readonly FolderNode[] = [
    { path: '', childFolders: [], docs: [storedDocumentPath('large.md')] },
  ];
  const documentCopies: unknown[] = [];
  const application: Pick<BrainApplication, 'readOnlySkillNames' | 'duplicatePath' | 'signal'> & {
    readonly docRegistry: Pick<
      BrainApplication['docRegistry'],
      'folderGraph' | 'duplicateAssetRecord'
    >;
  } = {
    docRegistry: {
      folderGraph: () => graph,
      duplicateAssetRecord: async () => ({ ok: false, reason: 'not-found' }),
    },
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    signal: () => {},
    duplicatePath: async (...args) => {
      documentCopies.push(args);
      return {
        ok: true,
        kind: 'file',
        path: 'large-copy.md',
        duplicatedDocNames: [storedDocumentPath('large-copy.md')],
      };
    },
  };
  const write: PageWrite = {
    application: application as BrainApplication,
    attribution: { actor: 'person', session: 's', summary: undefined },
    writerKey: 'person',
    requestId: 'request-1',
  };

  await expect(
    duplicateBrainPath(write, {
      kind: 'asset',
      path: 'large.md',
      suppliedWriterId: undefined,
      expectedAssetId: 'ast_the-file-that-was-at-large-md',
    }),
  ).rejects.toMatchObject({ problem: { status: 404 } });
  expect(documentCopies).toEqual([]);
});
