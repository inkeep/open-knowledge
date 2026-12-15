import { readLastOpenBrains, readLastWorkspace, rememberedBrainOrder } from '@/lib/last-open-brain';
import { readRouteBrains } from '@/lib/offline-routes';

export function rememberedLandingBrain(): string | null {
  for (const { brainPath, accountId, workspaceId, brainId } of readRouteBrains()) {
    if (readLastWorkspace(accountId) !== workspaceId) continue;
    const [first] = rememberedBrainOrder(readLastOpenBrains({ accountId, workspaceId }));
    if (first === brainId) return brainPath;
  }
  return null;
}
