import { expect, test } from 'vitest';
import type { PageWrite } from './brain-pages/context.ts';
import { type BrainByteJournal, deleteBrainPathThroughJournal } from './brain-trash.ts';
import { SymlinkLoopError } from './fs-safety.ts';
import { ContentTrashPutError } from './services/content-trash.ts';

const asset = { path: 'trip/map.png', assetId: 'asset-1' };

function deleteWhileTheJournalFinds(found: unknown) {
  const write = {
    application: {
      docRegistry: { deleteAssetRecord: async () => ({ ok: true }) },
      readOnlySkillNames: new Set<string>(),
    },
  } as unknown as PageWrite;
  const journal = {
    deleteAsset: async () => {
      throw new ContentTrashPutError(found);
    },
    holdFolderDelete: async () => () => {},
  } as unknown as BrainByteJournal;
  const local = {
    assertDeleteSource: () => {},
    resolveAssetPath: () => asset,
    folderBranch: undefined,
  } as unknown as Parameters<typeof deleteBrainPathThroughJournal>[2];
  return deleteBrainPathThroughJournal(
    write,
    { kind: 'asset', path: asset.path, permanent: true },
    local,
    journal,
  );
}

test('a link loop the journal finds just before the move is answered as the loop, not a trash failure', async () => {
  const loop = new SymlinkLoopError();

  await expect(deleteWhileTheJournalFinds(loop)).rejects.toBe(loop);
});
