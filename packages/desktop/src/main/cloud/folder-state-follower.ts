import type { CloudFolderStateEvent } from '@inkeep/openknowledge-core/desktop-bridge';
import type { AssetDropRegistry } from './asset-drops.ts';
import type { AssetStatusRelay } from './asset-status-relay.ts';

export interface FolderStateFollowerDeps {
  readonly relay: Pick<AssetStatusRelay, 'forget'>;
  readonly drops: Pick<AssetDropRegistry, 'forget'>;
}

export function followFolderState(
  deps: FolderStateFollowerDeps,
): (event: CloudFolderStateEvent) => void {
  const folderByBrain = new Map<string, string>();
  return (event) => {
    if (event.state === null) {
      folderByBrain.delete(event.projectUrl);
      deps.relay.forget(event.projectUrl, 'folder');
      deps.drops.forget(event.projectUrl, 'folder');
      return;
    }
    const previous = folderByBrain.get(event.projectUrl);
    folderByBrain.set(event.projectUrl, event.state.folder);
    if (previous !== undefined && previous !== event.state.folder) {
      deps.relay.forget(event.projectUrl, 'folder');
    }
  };
}
