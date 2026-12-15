import { SINGLE_FILE_PARENT_STOP } from '@inkeep/openknowledge-core';

export type SpawnedServerStopMode = SpawnedServerStop['mode'];

export type SpawnedServerStop =
  | { readonly mode: 'signal' }
  | { readonly mode: 'parent-ipc'; readonly request: () => Promise<void> };

export function singleFileParentStop(
  child: { send(message: string, callback: (error: Error | null) => void): boolean },
  hasExited: () => boolean,
): () => Promise<void> {
  const exitedError = () =>
    Object.assign(new Error('the single-file server has already exited'), { code: 'ESRCH' });
  return async () => {
    if (hasExited()) throw exitedError();
    return new Promise<void>((resolve, reject) => {
      child.send(SINGLE_FILE_PARENT_STOP, (error) => {
        if (error === null) resolve();
        else if (hasExited()) reject(exitedError());
        else reject(error);
      });
    });
  };
}
