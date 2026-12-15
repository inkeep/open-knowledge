import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { type PageItem, pageItemsOf } from '@/editor/extensions/wiki-link-suggestion';
import { loadBrainListing } from '@/lib/brain-listing-loader';
import type { CloudBrainRef } from '@/lib/data/clients/clients';

export async function listCloudBrainPages(
  brain: CloudBrainRef,
  name: string,
  signal: AbortSignal,
): Promise<PageItem[]> {
  const { listBrainEntries } = await loadBrainListing();
  const { entries } = await listBrainEntries({ recursive: true }, undefined, {
    brain: { kind: 'cloud', brain, name },
    dataPath: canonicalCloudBrainPath(brain.brainId),
    signal,
  });
  return pageItemsOf(entries, { includeFolders: true });
}
