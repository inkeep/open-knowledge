import { useEffect, useState } from 'react';
import { useLocalFilesConfirmed } from './brain-capabilities';
import type { Brain } from './brain-paths';
import { getShownBrain } from './brain-scope';
import { readShownLocalBrainFolder } from './local-brain-folder';
import { shownLocalBrainFolder, useShownLocalBrainFolder } from './shown-brain-listing';

function currentWindow(): Window | undefined {
  return typeof window === 'undefined' ? undefined : window;
}

export function useBrain(): Brain | null {
  const listed = syncBrain(currentWindow(), useShownLocalBrainFolder());
  const listedKnown = listed !== null;
  const localFiles = useLocalFilesConfirmed();
  const [fetched, setFetched] = useState<Brain | null>(null);

  useEffect(() => {
    if (listedKnown || !localFiles) return;

    let active = true;
    readShownLocalBrainFolder()
      .then((folder) => {
        if (!active || folder === undefined) return;
        setFetched(folder);
      })
      .catch((err) => {
        console.warn('[useBrain] reading the local brain failed:', err);
      });
    return () => {
      active = false;
    };
  }, [listedKnown, localFiles]);

  return listed ?? fetched;
}

export function resolveSyncBrain(windowLike: Window | undefined = currentWindow()): Brain | null {
  return syncBrain(windowLike, shownLocalBrainFolder());
}

function syncBrain(windowLike: Window | undefined, folder: string | null): Brain | null {
  const okDesktop = windowLike?.okDesktop;
  if (!okDesktop) return null;
  const pathSeparator = okDesktop.platform === 'win32' ? '\\' : '/';
  const shown = getShownBrain();
  if (shown?.kind === 'lone-file')
    return { contentDir: folderHolding(shown.path, pathSeparator), pathSeparator };
  return folder === null ? null : { contentDir: folder, pathSeparator };
}

function folderHolding(path: string, separator: '/' | '\\'): string {
  const folder = path.slice(0, path.lastIndexOf(separator));
  return folder === '' || folder.endsWith(':') ? `${folder}${separator}` : folder;
}
