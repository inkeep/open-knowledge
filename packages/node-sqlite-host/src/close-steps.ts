import { writeSync } from 'node:fs';
import { getLogger } from '@inkeep/openknowledge-server';

export type CloseStepEvent = Readonly<{
  step: string;
  atNs: string;
}> &
  (Readonly<{ phase: 'start' | 'end' }> | Readonly<{ phase: 'failure'; error: unknown }>);

export type CloseStepObserver = (event: CloseStepEvent) => undefined;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createCloseSteps(observer?: CloseStepObserver) {
  const emit = (event: CloseStepEvent): void => {
    let observerFailed = false;
    let observerError: unknown;
    try {
      observer?.(event);
    } catch (error) {
      observerFailed = true;
      observerError = error;
    }
    const fields = () => ({
      event: 'host-close-step',
      step: event.step,
      phase: event.phase,
      atNs: event.atNs,
      observerFailed,
      ...(observerFailed ? { observerError: errorText(observerError) } : {}),
    });
    try {
      const log = getLogger('node-host-close');
      if (event.phase === 'failure') {
        log.warn({ ...fields(), err: event.error }, 'Node host close step');
      } else {
        log.info(fields(), 'Node host close step');
      }
    } catch {
      try {
        writeSync(
          2,
          `${JSON.stringify({
            ...fields(),
            ...(event.phase === 'failure' ? { err: errorText(event.error) } : {}),
            logging: 'unavailable',
          })}\n`,
        );
      } catch {}
    }
  };
  const report = (step: string, phase: 'start' | 'end'): void =>
    emit({ step, phase, atNs: process.hrtime.bigint().toString() });
  const failed = (step: string, error: unknown): void =>
    emit({ step, phase: 'failure', atNs: process.hrtime.bigint().toString(), error });
  return {
    async run<T>(step: string, operation: () => T | Promise<T>): Promise<T> {
      report(step, 'start');
      try {
        const result = await operation();
        report(step, 'end');
        return result;
      } catch (error) {
        failed(step, error);
        throw error;
      }
    },
    runSync<T>(step: string, operation: () => T): T {
      report(step, 'start');
      try {
        const result = operation();
        report(step, 'end');
        return result;
      } catch (error) {
        failed(step, error);
        throw error;
      }
    },
  };
}
