import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { runBrainCli } from '../../brain-cli.ts';
import type { Interrupt, InterruptWatch } from '../interrupts.ts';

const beforeStart = vi.hoisted(() => ({ interrupt: undefined as Interrupt | undefined }));
const answered = vi.hoisted(() => ({ exit: undefined as number | undefined }));

vi.mock('../../commands/upload.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../commands/upload.ts')>();
  return {
    ...actual,
    runCloudUpload: (...args: Parameters<typeof actual.runCloudUpload>) =>
      answered.exit === undefined ? actual.runCloudUpload(...args) : Promise.resolve(answered.exit),
  };
});

vi.mock('../interrupts.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../interrupts.ts')>();
  return {
    ...actual,
    watchInterrupts: async (): Promise<InterruptWatch> => {
      const received = beforeStart.interrupt;
      const controller = new AbortController();
      if (received) controller.abort(new Error(`${received} interrupted the command`));
      return { signal: controller.signal, received: () => received, release: () => undefined };
    },
  };
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  beforeStart.interrupt = undefined;
  answered.exit = undefined;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test.for([
  ['note.md', 'SIGINT', 130],
  ['data.bin', 'SIGTERM', 143],
] as const)(
  'an upload of %s cancelled by %s before it starts says nothing was uploaded and exits %i',
  async ([file, interrupt, exit]) => {
    const dir = await mkdtemp(join(tmpdir(), 'ok-upload-interrupt-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, file), '# Note\n');
    beforeStart.interrupt = interrupt;
    const err: string[] = [];
    const code = await runBrainCli(['upload', file], {
      home: dir,
      cwd: dir,
      env: {},
      io: { out: () => {}, err: (text) => err.push(text) },
    });
    expect(err.join('')).toBe(
      `error: The upload of ${file} was interrupted before it started, so nothing was uploaded. [upload-interrupted]\n`,
    );
    expect(code).toBe(exit);
  },
);

test.for([
  ['SIGINT', 0, 0],
  ['SIGTERM', 0, 0],
  ['SIGINT', 1, 1],
  ['SIGTERM', 1, 1],
  ['SIGINT', 69, 130],
  ['SIGTERM', 130, 143],
] as const)(
  'an upload interrupted by %s that ends with exit %i exits %i, keeping a saved or may-have-saved answer',
  async ([interrupt, answer, exit]) => {
    const dir = await mkdtemp(join(tmpdir(), 'ok-upload-interrupt-'));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(join(dir, 'shot.png'), 'png');
    beforeStart.interrupt = interrupt;
    answered.exit = answer;
    const code = await runBrainCli(['upload', 'shot.png'], {
      home: dir,
      cwd: dir,
      env: {},
      io: { out: () => {}, err: () => {} },
    });
    expect(code).toBe(exit);
  },
);
