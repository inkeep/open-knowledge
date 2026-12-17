import type { DesktopProductName } from '@inkeep/openknowledge-core';
import { type BackgroundHostPaths, otherInstallSyncing } from '@inkeep/openknowledge-core/server';

export function localFolderSyncRefusal(
  folder: string,
  channel: DesktopProductName,
  paths: BackgroundHostPaths,
  warn: (message: string) => void,
): string | undefined {
  try {
    const other = otherInstallSyncing(
      folder,
      paths.stateRoot,
      paths.home,
      ({ productLabel, registryPath }) =>
        warn(`Could not check which folders ${productLabel} syncs. Check ${registryPath}.`),
      { failClosedOnUnreadable: channel === 'oss' },
    );
    if (other)
      return `Stop syncing this folder in ${other.productLabel} before opening it as a local brain.`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}
