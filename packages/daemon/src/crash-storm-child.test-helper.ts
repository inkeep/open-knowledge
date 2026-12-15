import {
  stormError,
  stormObserve,
  stormProcessSample,
} from './crash-storm-observation.test-helper.ts';
import { SyncCoordinator } from './sync-coordinator.ts';

const CHILD_DIAGNOSTIC_LIMIT = 2 * 1024 * 1024;

export function installStormChildObservation(): void {
  let sequence = 0;
  let writeFailures = 0;
  let emittedBytes = 0;
  let truncated = false;
  const emit = (record: object): void => {
    if (truncated) return;
    try {
      const line = `STORM_DIAGNOSTIC ${JSON.stringify({
        sequence: sequence++,
        writeFailures,
        ...stormProcessSample(),
        ...record,
      })}\n`;
      if (emittedBytes + Buffer.byteLength(line) > CHILD_DIAGNOSTIC_LIMIT) {
        truncated = true;
        process.stdout.write(
          `STORM_DIAGNOSTIC ${JSON.stringify({
            sequence: sequence++,
            kind: 'diagnostic-output-truncated',
            emittedBytes,
            limitBytes: CHILD_DIAGNOSTIC_LIMIT,
          })}\n`,
        );
        return;
      }
      process.stdout.write(line);
      emittedBytes += Buffer.byteLength(line);
    } catch {
      writeFailures += 1;
    }
  };

  const start = SyncCoordinator.start;
  SyncCoordinator.start = (config) =>
    start.call(SyncCoordinator, {
      ...config,
      onEvent: (event) => {
        emit({ kind: 'coordinator-event', event });
        config.onEvent?.(event);
      },
    });

  const send = globalThis.fetch;
  let requestSequence = 0;
  globalThis.fetch = async (input, init) => {
    const requestId = requestSequence++;
    const started = performance.now();
    const request = {
      requestId,
      target: stormObserve(() => {
        const url = new URL(input instanceof Request ? input.url : String(input));
        return {
          method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
          pathname: url.pathname,
          query: Object.fromEntries(
            ['recursive', 'limit', 'cursor'].flatMap((name) => {
              const value = url.searchParams.get(name);
              return value === null ? [] : [[name, value]];
            }),
          ),
        };
      }),
    };
    emit({ kind: 'http-start', ...request });
    try {
      const response = await send(input, init);
      emit({
        kind: 'http-headers',
        ...request,
        elapsedMs: performance.now() - started,
        status: response.status,
      });
      return response;
    } catch (error) {
      emit({
        kind: 'http-error',
        ...request,
        elapsedMs: performance.now() - started,
        error: stormError(error),
      });
      throw error;
    }
  };
  emit({ kind: 'observer-installed', node: process.version, platform: process.platform });
}
