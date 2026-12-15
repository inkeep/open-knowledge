import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';

export interface WorkerSandbox {
  readonly root: string;
  readonly contentDir: string;
  readonly stateRoot: string;
}

export function createWorkerSandbox(prefix: string): WorkerSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  try {
    const sandbox: WorkerSandbox = {
      root,
      contentDir: join(root, 'content'),
      stateRoot: join(root, 'state'),
    };
    writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
    mkdirSync(sandbox.contentDir);
    mkdirSync(sandbox.stateRoot);
    return sandbox;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
}
