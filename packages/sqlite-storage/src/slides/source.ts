import {
  SlidePreviewError,
  type SlidePreviewSource,
  SlidePreviewSourceSchema,
} from '@inkeep/openknowledge-core/slides-preview';
import { isSystemDoc, parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainStorageBundle } from '../brain-storage.ts';
import type { SlideAssetBytes } from './asset-stream.ts';
import type { SlideAssetReader } from './assets.ts';

export interface SlideSourceOptions {
  brainId: string;
  storage: BrainStorageBundle;
  readAssets: SlideAssetReader;
  assetBytes?: SlideAssetBytes;
}

export async function readCommittedSlideHead(
  options: SlideSourceOptions,
  docId: string,
): Promise<Omit<SlidePreviewSource, 'assets'> | undefined> {
  const { storage } = options;
  const id = parseDocId(docId);
  const name = storage.docRegistry.pathForId(id);
  if (!name || isSystemDoc(name)) return;
  const head = await storage.collaborationPersistence.readStoredHead(name);
  const current = storage.docRegistry.lookupForLoad(name);
  if (!head.ok || !current || current.id !== id) return;
  if (!head.version) throw new Error('Committed source version is required');
  if (current.epoch !== head.version.epoch) return;
  if (!SlidePreviewSourceSchema.shape.content.safeParse(head.content).success)
    throw new SlidePreviewError({ code: 'limit' }, false);
  const after = storage.docRegistry.lookupForLoad(name);
  if (!after || after.id !== id || after.epoch !== head.version.epoch) return;
  return {
    projectId: options.brainId,
    docId,
    name,
    ...head.version,
    content: head.content,
  };
}
