import { type FSWatcher, statSync, watch } from 'node:fs';
import { basename } from 'node:path';

export interface LocalBrainsWatch {
  close(): void;
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function watchLocalBrains(options: {
  readonly stateRoot: string;
  readonly brainsRoot: string;
  readonly changed: () => void;
  readonly log: (message: string) => void;
}): LocalBrainsWatch {
  const { changed, log } = options;
  const brainsName = basename(options.brainsRoot);
  let brains: { readonly watcher: FSWatcher; readonly ino: number } | undefined;
  let closed = false;

  const unwatchBrains = () => {
    brains?.watcher.close();
    brains = undefined;
  };
  const watchBrains = () => {
    let ino: number;
    try {
      ino = statSync(options.brainsRoot).ino;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
        log(`local projects folder is not watched: ${message(error)}`);
      unwatchBrains();
      return;
    }
    if (brains?.ino === ino) return;
    unwatchBrains();
    try {
      const watcher = watch(options.brainsRoot, () => changed());
      watcher.on('error', (error) => {
        log(`local projects folder is no longer watched: ${message(error)}`);
        if (brains?.watcher === watcher) unwatchBrains();
      });
      brains = { watcher, ino };
    } catch (error) {
      log(`local projects folder is not watched: ${message(error)}`);
    }
  };

  let root: FSWatcher | undefined;
  try {
    root = watch(options.stateRoot, (_event, name) => {
      if (closed || name !== brainsName) return;
      watchBrains();
      changed();
    });
    root.on('error', (error) => log(`local projects are no longer watched: ${message(error)}`));
  } catch (error) {
    log(`local projects are not watched: ${message(error)}`);
  }
  watchBrains();

  return {
    close() {
      closed = true;
      root?.close();
      unwatchBrains();
    },
  };
}
