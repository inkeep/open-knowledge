import { channel } from 'node:diagnostics_channel';
import { type FakeTimersConfig, vi } from 'vitest';
import { timerRepairWarning } from './shared-worker-timer-warning.ts';

const clockHosts = {
  setTimeout: globalThis,
  clearTimeout: globalThis,
  setInterval: globalThis,
  clearInterval: globalThis,
  setImmediate: globalThis,
  clearImmediate: globalThis,
  requestAnimationFrame: globalThis,
  cancelAnimationFrame: globalThis,
  requestIdleCallback: globalThis,
  cancelIdleCallback: globalThis,
  queueMicrotask: globalThis,
  Date: globalThis,
  Temporal: globalThis,
  Intl: globalThis,
  performance: globalThis,
  hrtime: process,
  nextTick: process,
} satisfies Record<NonNullable<FakeTimersConfig['toFake']>[number], object>;

type Slot = {
  name: string;
  host: object;
  descriptor: PropertyDescriptor | undefined;
  value: unknown;
};

const stateKey = Symbol.for('openknowledge.shared-worker-timers');
const worker = globalThis as typeof globalThis & {
  [stateKey]?: { previous: string; slots: Slot[]; captured: boolean };
};

const observations = channel('openknowledge.shared-worker-timers');

export function enter(file: string) {
  const state = worker[stateKey];
  if (state) {
    if (!state.captured) {
      restoreBindings(state.slots);
      state.previous = file;
      return;
    }
    const dirty = changed(state.slots);
    if (dirty.length) {
      repair(state.slots);
      observations.publish({ phase: 'entry-repaired', previous: state.previous, keys: dirty });
      // biome-ignore lint/suspicious/noUndeclaredEnvVars: Turbo passes GITHUB_* through to tasks, and this warning does not change their verdict.
      if (process.env.GITHUB_ACTIONS === 'true') {
        const { annotation, message } = timerRepairWarning(
          { previous: state.previous, successor: file, keys: dirty },
          process.env,
        );
        const stdout = process.stdout;
        let reported = false;
        const reportFailure = (error: Error) => {
          if (reported) return;
          reported = true;
          process.emitWarning(
            `Could not write the shared worker timer repair annotation: ${error.message} ${message}`,
          );
        };
        if (stdout.writable) {
          stdout.once('error', reportFailure);
          stdout.write(annotation, (error) => {
            if (error) reportFailure(error);
            else stdout.off('error', reportFailure);
          });
        } else {
          reportFailure(stdout.errored ?? new Error('stdout is not writable'));
        }
      }
    }
    state.previous = file;
  } else {
    worker[stateKey] = { previous: file, slots: snapshot(), captured: false };
  }
}

export function capture() {
  const state = worker[stateKey];
  if (!state) throw new Error('Timer baseline setup ran before worker entry');
  if (!state.captured) {
    vi.isFakeTimers();
    state.slots = snapshot();
    state.captured = true;
  }
}

function snapshot(): Slot[] {
  return Object.entries(clockHosts).map(([name, host]) => ({
    name,
    host,
    descriptor: Object.getOwnPropertyDescriptor(host, name),
    value: Reflect.get(host, name),
  }));
}

function changed(slots: Slot[]) {
  return slots.filter(isChanged).map(({ name }) => name);
}

function isChanged({ name, host, value, descriptor }: Slot) {
  return (
    Reflect.get(host, name) !== value || Object.hasOwn(host, name) !== (descriptor !== undefined)
  );
}

function repair(slots: Slot[]) {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  restoreBindings(slots);
}

function restoreBindings(slots: Slot[]) {
  for (const { name, host, descriptor, value } of slots.filter(isChanged)) {
    if (!descriptor) Reflect.deleteProperty(host, name);
    else if (Reflect.defineProperty(host, name, descriptor) && descriptor.set)
      Reflect.set(host, name, value);
  }
  const failed = changed(slots);
  if (failed.length)
    throw new Error(`Could not restore worker timer bindings: ${failed.join(', ')}`);
}
