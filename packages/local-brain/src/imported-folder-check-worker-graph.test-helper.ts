import { writeSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { isMainThread } from 'node:worker_threads';

const graphFd = 3;

if (!isMainThread) {
  registerHooks({
    resolve(specifier, context, nextResolve) {
      writeSync(graphFd, `${specifier}\n`);
      return nextResolve(specifier, context);
    },
  });
}
