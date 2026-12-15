import { isProcessAlive, readServerLock } from '@inkeep/openknowledge-server';
import type { WindowManagerDeps } from './window-manager.ts';

type ServerProcessProbes = Required<Pick<WindowManagerDeps, 'readServerLock' | 'isProcessAlive'>>;

export function serverProcessProbes(): ServerProcessProbes {
  return {
    readServerLock: (lockDir) => readServerLock(lockDir),
    isProcessAlive: (pid) => isProcessAlive(pid),
  };
}
