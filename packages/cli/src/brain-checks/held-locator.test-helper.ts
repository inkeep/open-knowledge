import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const [locator, gatePath, timeout, probeBrainId] = process.argv.slice(2);
const send = process.send?.bind(process);
assert(locator && gatePath && timeout && send);

const measure = <T>(inspect: () => T): T => {
  try {
    return inspect();
  } catch (error) {
    send({ locatorError: String(error) });
    throw error;
  }
};

const target = measure(() => fs.statSync(locator, { bigint: true }));
assert(target.isFile());
fs.readFileSync = new Proxy(fs.readFileSync, {
  apply(read, receiver, args: unknown[]) {
    const [file] = args;
    if (file === locator) {
      const fd = measure(() => fs.openSync(locator, 'r'));
      try {
        return Reflect.apply(fs.readFileSync, receiver, [fd, ...args.slice(1)]);
      } finally {
        fs.closeSync(fd);
      }
    }
    if (typeof file !== 'number') return Reflect.apply(read, receiver, args);
    const opened = measure(() => fs.fstatSync(file, { bigint: true }));
    if (opened.dev !== target.dev || opened.ino !== target.ino) {
      return Reflect.apply(read, receiver, args);
    }
    send(locator);
    try {
      using gate = new DatabaseSync(gatePath, { readOnly: true, timeout: Number(timeout) });
      gate.prepare('SELECT value FROM gate').get();
      return Reflect.apply(read, receiver, args);
    } finally {
      send('read-finished');
    }
  },
});
syncBuiltinESMExports();

if (probeBrainId !== undefined) {
  assert.equal(JSON.parse(fs.readFileSync(locator, 'utf8')).projectId, probeBrainId);
} else {
  const { answerBrainQuestion, runBrainCheckHelper } = await import('./answer.ts');
  const pending = new Set<Promise<unknown>>();
  runBrainCheckHelper(async (question) => {
    const answer = Promise.resolve(answerBrainQuestion(question));
    pending.add(answer);
    try {
      return await answer;
    } finally {
      pending.delete(answer);
    }
  });
  process.on('message', (message) => {
    if (message === 'checkpoint')
      setImmediate(async () => {
        await Promise.allSettled(pending);
        send('checkpoint');
      });
  });
}
