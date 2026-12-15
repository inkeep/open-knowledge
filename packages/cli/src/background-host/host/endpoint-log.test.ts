import { describe, expect, test } from 'vitest';
import type { LocalEndpointLogEvent } from '../endpoint/local-endpoint.ts';
import {
  ENDPOINT_LOG_LINES_PER_KIND,
  ENDPOINT_LOG_WINDOW_MS,
  limitEndpointLog,
} from './endpoint-log.ts';

const refusedOrigin: LocalEndpointLogEvent = {
  event: 'local-endpoint.refused',
  reason: 'origin',
  upgrade: false,
};
const signedOut: LocalEndpointLogEvent = { event: 'local-endpoint.answered', state: 'signed_out' };

function logUnderTest() {
  const written: Record<string, unknown>[] = [];
  let clock = 0;
  let timer: { readonly at: number; readonly run: () => void } | undefined;
  const log = limitEndpointLog({
    write: (fields) => written.push(fields),
    now: () => clock,
    setTimer: (run, ms) => {
      timer = { at: clock + ms, run };
      return timer;
    },
    clearTimer: (handle) => {
      if (handle === timer) timer = undefined;
    },
  });
  return {
    log,
    written,
    advanceTo: (at: number) => {
      clock = at;
      const due = timer;
      if (due !== undefined && due.at <= clock) {
        timer = undefined;
        due.run();
      }
    },
  };
}

const times = (count: number, fields: LocalEndpointLogEvent) =>
  Array.from({ length: count }, () => fields);

describe('the endpoint’s log lines', () => {
  test('at ordinary volume each line is written at once', () => {
    const { log, written } = logUnderTest();

    for (const fields of times(ENDPOINT_LOG_LINES_PER_KIND, refusedOrigin))
      log.event(fields, 'refused');

    expect(written).toEqual(times(ENDPOINT_LOG_LINES_PER_KIND, refusedOrigin));
  });

  test('past the rate, lines of one kind are counted and the count is written when the window ends, while other kinds are written at once', () => {
    const { log, written, advanceTo } = logUnderTest();

    for (const fields of times(ENDPOINT_LOG_LINES_PER_KIND + 3, refusedOrigin))
      log.event(fields, 'refused');
    log.event(signedOut, 'answered');
    expect(written).toEqual([...times(ENDPOINT_LOG_LINES_PER_KIND, refusedOrigin), signedOut]);

    advanceTo(ENDPOINT_LOG_WINDOW_MS);

    expect(written.at(-1)).toEqual({
      event: 'local-endpoint.held-back',
      of: 'local-endpoint.refused',
      reason: 'origin',
      upgrade: false,
      count: 3,
    });
    log.event(refusedOrigin, 'refused');
    expect(written.at(-1)).toEqual(refusedOrigin);
  });

  test('relayed sockets’ closes count toward one kind per closer and failure, whatever their close codes, and every line written keeps its code', () => {
    const { log, written, advanceTo } = logUnderTest();
    const closes = Array.from(
      { length: ENDPOINT_LOG_LINES_PER_KIND + 5 },
      (_, index): LocalEndpointLogEvent => ({
        event: 'local-endpoint.relay-closed',
        by: 'page',
        code: String(4000 + index),
      }),
    );

    for (const fields of closes) log.event(fields, 'closed');
    expect(written).toEqual(closes.slice(0, ENDPOINT_LOG_LINES_PER_KIND));

    advanceTo(ENDPOINT_LOG_WINDOW_MS);

    expect(written.at(-1)).toEqual({
      event: 'local-endpoint.held-back',
      of: 'local-endpoint.relay-closed',
      by: 'page',
      count: 5,
    });
  });

  test('closing writes the count of what is still held back', () => {
    const { log, written } = logUnderTest();
    for (const fields of times(ENDPOINT_LOG_LINES_PER_KIND + 2, signedOut))
      log.event(fields, 'answered');

    log.close();

    expect(written.at(-1)).toEqual({
      event: 'local-endpoint.held-back',
      of: 'local-endpoint.answered',
      state: 'signed_out',
      count: 2,
    });
  });
});
