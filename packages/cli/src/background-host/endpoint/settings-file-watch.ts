import { type FSWatcher, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { failureCode } from './failure-code.ts';
import type { LocalEndpointLogEvent } from './local-endpoint.ts';

interface SettingsFileWatch {
  close(): void;
}

export function watchSettingsFile(
  path: string,
  changed: () => void,
  event: (fields: LocalEndpointLogEvent, message: string) => void,
): SettingsFileWatch {
  const name = basename(path);
  const unwatched = (error: unknown) =>
    event(
      { event: 'local-endpoint.settings-unwatched', failure: failureCode(error) },
      'the local endpoint does not watch this computer’s settings file',
    );
  let watcher: FSWatcher | undefined;
  try {
    watcher = watch(dirname(path), (_change, changedName) => {
      if (changedName === name) changed();
    });
    watcher.on('error', (error) => {
      unwatched(error);
      watcher?.close();
    });
  } catch (error) {
    unwatched(error);
  }
  return { close: () => watcher?.close() };
}
