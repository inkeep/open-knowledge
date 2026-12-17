import { readSync } from 'node:fs';
import { isObject } from '../utils/is-object.ts';
import { probeOwnManagedEditorMcpEntry } from './acp-harness-probe.ts';

const [cwd, home] = process.argv.slice(2);
if (cwd === undefined || home === undefined) throw new Error('expected <cwd> <home> arguments');

function blockUntilStdinIsReadable(): void {
  const nap = new Int32Array(new SharedArrayBuffer(4));
  for (;;) {
    try {
      readSync(0, Buffer.alloc(1));
      return;
    } catch (error) {
      if (!isObject(error) || error.code !== 'EAGAIN') throw error;
      Atomics.wait(nap, 0, 0, 10);
    }
  }
}

void probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] });
blockUntilStdinIsReadable();
process.exit(0);
