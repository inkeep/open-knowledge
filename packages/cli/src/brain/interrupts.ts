import { EXIT } from './generator/exit-codes.ts';

const INTERRUPTS = ['SIGINT', 'SIGTERM'] as const satisfies readonly NodeJS.Signals[];

export const uploadHandoff = {
  marker: 'OK_UPLOAD_HANDOFF',
  ready: 'upload-ready',
  start: 'upload-start',
  cancel: 'upload-cancel-before-start',
  interrupt: 'upload-interrupt',
  release: 'upload-release',
} as const;

export type Interrupt = (typeof INTERRUPTS)[number];

export interface InterruptWatch {
  readonly signal: AbortSignal;
  received(): Interrupt | undefined;
  release(): void;
}

function watchNativeInterrupts(): InterruptWatch {
  const controller = new AbortController();
  let received: Interrupt | undefined;
  const listeners = INTERRUPTS.map((interrupt) => ({
    interrupt,
    listener: () => {
      received = interrupt;
      release();
      controller.abort(new Error(`${interrupt} interrupted the command`));
    },
  }));
  const release = () => {
    for (const { interrupt, listener } of listeners) process.off(interrupt, listener);
  };
  for (const { interrupt, listener } of listeners) process.on(interrupt, listener);
  return { signal: controller.signal, received: () => received, release };
}

export async function watchInterrupts(): Promise<InterruptWatch> {
  if (process.env[uploadHandoff.marker] !== '1') return watchNativeInterrupts();
  delete process.env[uploadHandoff.marker];
  if (!process.connected || !process.send) return watchNativeInterrupts();
  const send = process.send.bind(process);

  const controller = new AbortController();
  const ready = Promise.withResolvers<void>();
  let received: Interrupt | undefined;
  let nativeSeen = false;
  let relaySeen = false;
  let released = false;
  let absorbLateInterrupt = false;
  const absorbLateNative = () => {
    absorbLateInterrupt = false;
  };

  const abort = (interrupt: Interrupt) => {
    received = interrupt;
    controller.abort(new Error(`${interrupt} interrupted the command`));
  };
  const nativeInterrupt = () => {
    nativeSeen = true;
    if (!received) abort('SIGINT');
    else if (received === 'SIGTERM') process.exit(EXIT.cancelled);
  };
  const terminate = () => {
    if (received) process.exit(EXIT.terminated);
    abort('SIGTERM');
  };
  const message = (notice: unknown) => {
    if (released) {
      if (notice === uploadHandoff.release && process.connected) process.disconnect();
      if (notice === uploadHandoff.interrupt) {
        if (relaySeen || !absorbLateInterrupt) process.exit(EXIT.cancelled);
        absorbLateInterrupt = false;
        process.off('SIGINT', absorbLateNative);
      }
      return;
    }
    if (notice === uploadHandoff.start || notice === uploadHandoff.cancel) {
      if (notice === uploadHandoff.cancel && !received) abort('SIGINT');
      ready.resolve();
    } else if (notice === uploadHandoff.interrupt) {
      if (relaySeen || received === 'SIGTERM') process.exit(EXIT.cancelled);
      relaySeen = true;
      if (!received) abort('SIGINT');
    }
  };
  const disconnect = () => {
    process.off('message', message);
    if (received) {
      process.off('SIGINT', nativeInterrupt);
      process.off('SIGTERM', terminate);
    }
    ready.resolve();
  };
  process.once('SIGINT', nativeInterrupt);
  process.once('SIGTERM', terminate);
  process.on('message', message);
  process.once('disconnect', disconnect);
  send(uploadHandoff.ready, (error) => {
    if (error && process.connected) process.disconnect();
  });
  await ready.promise;
  process.channel?.unref();
  return {
    signal: controller.signal,
    received: () => received,
    release: () => {
      if (released) return;
      released = true;
      process.off('SIGTERM', terminate);
      process.off('SIGINT', nativeInterrupt);
      if (!process.connected) return;
      absorbLateInterrupt = received === 'SIGINT' && !(nativeSeen && relaySeen);
      if (absorbLateInterrupt) {
        process.once('SIGINT', absorbLateNative);
      }
      send(uploadHandoff.release, () => {});
    },
  };
}

export function interruptExitCode(interrupt: Interrupt): number {
  return interrupt === 'SIGINT' ? EXIT.cancelled : EXIT.terminated;
}
