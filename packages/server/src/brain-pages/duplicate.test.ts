import { expect, test } from 'vitest';
import type { BrainApplication } from '../brain-application.ts';
import { createDocExtensions } from '../doc-extensions.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from '../skill-bundles.ts';
import type { FolderNode } from '../storage/providers.ts';
import type { PageWrite } from './context.ts';
import { duplicateBrainPath } from './duplicate.ts';

test('an asset copy that names its asset by ID refuses when a document has taken that path, and copies nothing', async () => {
  const graph: readonly FolderNode[] = [{ path: '', childFolders: [], docs: ['large'] }];
  const documentCopies: unknown[] = [];
  const application: Pick<
    BrainApplication,
    'docExtensions' | 'readOnlySkillNames' | 'duplicatePath' | 'signal'
  > & {
    readonly docRegistry: Pick<
      BrainApplication['docRegistry'],
      'folderGraph' | 'duplicateAssetRecord'
    >;
  } = {
    docRegistry: {
      folderGraph: () => graph,
      duplicateAssetRecord: async () => ({ ok: false, reason: 'not-found' }),
    },
    docExtensions: createDocExtensions(),
    readOnlySkillNames: INTERNAL_BUNDLE_SKILL_NAMES,
    signal: () => {},
    duplicatePath: async (...args) => {
      documentCopies.push(args);
      return {
        ok: true,
        kind: 'file',
        path: 'large-copy.md',
        duplicatedDocNames: ['large-copy'],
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
