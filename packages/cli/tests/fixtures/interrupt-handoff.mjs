import { readSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';

setTimeout(() => process.exit(70), Number(process.env.HANDOFF_TEST_TIMEOUT)).unref();

if (process.argv[2] === 'upload') {
  const { watchInterrupts } = await import('../../src/brain/interrupts.ts');
  const interrupts = await watchInterrupts();
  interrupts.signal.addEventListener('abort', () => writeSync(1, 'cleanup started\n'));
  const observe = () => writeSync(1, 'receiver observed interrupt\n');
  process.once('SIGINT', observe);
  const input = createInterface({ input: process.stdin, terminal: false });
  writeSync(1, `receiver ${process.pid} tty=${process.stdin.isTTY}\n`);
  for await (const line of input) {
    if (line === 'finish') {
      writeSync(1, interrupts.received() === 'SIGINT' ? 'cleanup finished\n' : 'uncancelled\n');
      process.exit(interrupts.received() === 'SIGINT' ? 130 : 0);
    }
    if (line === 'release') {
      interrupts.release();
      process.off('SIGINT', observe);
      writeSync(1, 'released\n');
      continue;
    }
    writeSync(1, `read ${line}\n`);
  }
} else {
  const { delegateToBrainCli } = await import('../../src/commands/brain-delegate.ts');
  process.once('SIGINT', () => {
    if (readSync(Number(process.env.HANDOFF_RELEASE_FD), Buffer.alloc(1)) !== 1) process.exit(70);
    setImmediate(() => writeSync(1, 'launcher dispatched\n'));
  });
  process.exitCode = await delegateToBrainCli(['upload'], import.meta.filename);
}
