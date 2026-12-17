import { ChildProcess } from 'node:child_process';
import { subscribe } from 'node:diagnostics_channel';
import { closeSync, openSync } from 'node:fs';
import { isObject } from '../utils/is-object.ts';
import { probeOwnManagedEditorMcpEntry } from './acp-harness-probe.ts';

const [cwd, home] = process.argv.slice(2);
if (cwd === undefined || home === undefined) throw new Error('expected <cwd> <home> arguments');

const spawnFailures: Array<{ file: string; code: unknown }> = [];
subscribe('tracing:child_process.spawn:error', (message) => {
  if (isObject(message) && message.process instanceof ChildProcess && isObject(message.error)) {
    spawnFailures.push({ file: message.process.spawnfile, code: message.error.code });
  }
});

const held: number[] = [];
try {
  for (;;) held.push(openSync('/dev/null', 'r'));
} catch (error) {
  if (!isObject(error) || error.code !== 'EMFILE') throw error;
}
const spare = held.pop();
if (spare !== undefined) closeSync(spare);

let outcome: { hit: unknown } | { rejected: string };
try {
  outcome = {
    hit: await probeOwnManagedEditorMcpEntry('claude', cwd, home, { systemBundlePaths: [] }),
  };
} catch (error) {
  outcome = { rejected: String(error) };
}
for (const fd of held) closeSync(fd);
process.stdout.write(JSON.stringify({ spawnFailures, ...outcome }));
