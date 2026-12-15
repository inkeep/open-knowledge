import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const parameters = new URL(import.meta.url).searchParams;
const held = parameters.get('held');
const gated = parameters.get('gated');
if (!held) throw new Error('Expected the held path');
const readSync = fs.readFileSync;
const releaseFd = 4;
const heldFd = 5;
const gateFd = 6;

function waitingFd(path: unknown): number | undefined {
  if (path === held) {
    fs.writeSync(heldFd, 'held\n');
    return releaseFd;
  }
  return path === gated ? gateFd : undefined;
}

fs.readFileSync = new Proxy(readSync, {
  apply(read, receiver, args) {
    const fd = waitingFd(args[0]);
    if (fd !== undefined) readSync(fd);
    return Reflect.apply(read, receiver, args);
  },
});
syncBuiltinESMExports();
