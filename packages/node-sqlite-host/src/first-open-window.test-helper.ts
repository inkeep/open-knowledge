import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { ImportCheckError, LocalBrainImport } from '@inkeep/openknowledge-local-brain';
import type { WriteAdmission } from '@inkeep/openknowledge-server';
import { onTestFinished, vi } from 'vitest';
import type { BrainOpenGate } from './brain-open-gate.ts';
import type { CloseStepEvent } from './close-steps.ts';

export function holdFirstOpenCheck() {
  const verify = LocalBrainImport.prototype.verify;
  const checking = Promise.withResolvers<void>();
  const aborted = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const spy = vi.spyOn(LocalBrainImport.prototype, 'verify').mockImplementationOnce(async function (
    this: LocalBrainImport,
    ...args: Parameters<LocalBrainImport['verify']>
  ) {
    const signal = args[1];
    if (signal?.aborted) aborted.resolve();
    signal?.addEventListener('abort', () => aborted.resolve(), { once: true });
    checking.resolve();
    await held.promise;
    return verify.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  return {
    checking: checking.promise,
    aborted: aborted.promise,
    release: () => held.resolve(),
    fail: (file: string) =>
      held.reject(new ImportCheckError([{ file, mismatch: 'stored-copy' }], 1)),
    crash: (error: Error) => held.reject(error),
  };
}

export function holdImportCopy() {
  const stage = LocalBrainImport.prototype.stage;
  const copying = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const spy = vi.spyOn(LocalBrainImport.prototype, 'stage').mockImplementationOnce(async function (
    this: LocalBrainImport,
    ...args: Parameters<LocalBrainImport['stage']>
  ) {
    copying.resolve();
    await held.promise;
    return stage.apply(this, args);
  });
  onTestFinished(() => spy.mockRestore());
  return { copying: copying.promise, release: () => held.resolve() };
}

export async function opened<Host extends { readonly opening?: Promise<void> }>(
  host: Host,
): Promise<Host> {
  await host.opening;
  return host;
}

type GateAdmission = WriteAdmission & Partial<Pick<BrainOpenGate, 'waitToRead'>>;

const waiting = new WeakMap<WriteAdmission, Array<() => void>>();

export function replaceReadWait(
  admission: GateAdmission | undefined,
  waitToRead: BrainOpenGate['waitToRead'],
): void {
  if (admission === undefined) throw new Error('Expected a first open to hold writes');
  admission.waitToRead = waitToRead;
}

export function nextAdmission(admission: GateAdmission | undefined): Promise<void> {
  if (admission === undefined) throw new Error('Expected a first open to hold writes');
  let waiters = waiting.get(admission);
  if (waiters === undefined) {
    const queue: Array<() => void> = [];
    waiters = queue;
    waiting.set(admission, queue);
    const admit = admission.admit.bind(admission);
    vi.spyOn(admission, 'admit').mockImplementation((write, call) => {
      queue.shift()?.();
      return admit(write, call);
    });
    const { waitToRead } = admission;
    if (waitToRead !== undefined) {
      const read = waitToRead.bind(admission);
      admission.waitToRead = (call) => {
        queue.shift()?.();
        return read(call);
      };
    }
  }
  const reached = Promise.withResolvers<void>();
  waiters.push(reached.resolve);
  return reached.promise;
}

export function holdImportProgressRemoval(
  record: string,
  openAtSteps: ReadonlySet<string>,
  observeRemoved: () => void = () => undefined,
) {
  const remove = fs.rm;
  const opened = Promise.withResolvers<void>();
  const removal = { entered: false, existedOnEntry: false, completed: false };
  const spy = vi.spyOn(fs, 'rm').mockImplementation(async (path, options) => {
    if (path !== record) return remove(path, options);
    removal.entered = true;
    removal.existedOnEntry = existsSync(record);
    await opened.promise;
    await remove(path, options);
    removal.completed = true;
    observeRemoved();
  });
  syncBuiltinESMExports();
  onTestFinished(() => {
    opened.resolve();
    spy.mockRestore();
    syncBuiltinESMExports();
  });
  return {
    removal,
    release: () => opened.resolve(),
    onCloseStep: (event: CloseStepEvent): undefined => {
      if (event.phase === 'start' && openAtSteps.has(event.step)) opened.resolve();
    },
  };
}
