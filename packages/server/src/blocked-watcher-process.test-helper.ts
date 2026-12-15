import { closeSync, openSync, read } from 'node:fs';

process.once('disconnect', () => process.exit(0));
process.on('message', (message) => {
  if (message === 'shutdown') process.exit(0);
});
if (!process.connected) process.exit(0);

const spec: unknown = JSON.parse(process.argv[2] ?? 'null');
if (
  typeof spec !== 'object' ||
  spec === null ||
  !('watch' in spec) ||
  !Array.isArray(spec.watch) ||
  typeof spec.watch[0] !== 'string'
) {
  throw new Error('blocked watcher process needs a FIFO path');
}

const reader = openSync(spec.watch[0], 'r');
read(reader, Buffer.alloc(1), 0, 1, null, (error) => {
  closeSync(reader);
  if (error) throw error;
  process.exit(0);
});
process.send?.({ kind: 'native-read-queued', pid: process.pid });
