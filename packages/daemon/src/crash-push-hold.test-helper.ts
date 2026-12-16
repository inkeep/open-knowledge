import { writeFileSync } from 'node:fs';
import { type DocReadFs, nodeDocReadFs } from './doc-target.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

export interface PushHold {
  readonly relPath: string;
  readonly marker: string;
}

export function installPushHold(hold: PushHold): void {
  let pushed = false;
  const heldOncePushed = <T>(read: () => Promise<T>): Promise<T> => {
    if (!pushed) return read();
    writeFileSync(hold.marker, '');
    return new Promise<T>(() => {});
  };
  const docReadFs: DocReadFs = {
    realpath: (path) => heldOncePushed(() => nodeDocReadFs.realpath(path)),
    lstat: (path) => heldOncePushed(() => nodeDocReadFs.lstat(path)),
    readlink: (path) => heldOncePushed(() => nodeDocReadFs.readlink(path)),
    open: (path, flags) => heldOncePushed(() => nodeDocReadFs.open(path, flags)),
  };
  const start = SyncCoordinator.start;
  SyncCoordinator.start = (config) =>
    start.call(SyncCoordinator, {
      ...config,
      docReadFs,
      onEvent: (event) => {
        if (event.kind === 'pushed' && event.relPath === hold.relPath) pushed = true;
        config.onEvent?.(event);
      },
    });
}
