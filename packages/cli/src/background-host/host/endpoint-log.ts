import type { LocalEndpointLogEvent } from '../endpoint/local-endpoint.ts';

export const ENDPOINT_LOG_LINES_PER_KIND = 10;
export const ENDPOINT_LOG_WINDOW_MS = 60_000;

type Kind = Readonly<Record<string, string | boolean>>;

export interface LimitedEndpointLog {
  event(fields: LocalEndpointLogEvent, message: string): void;
  close(): void;
}

function kindOf(fields: LocalEndpointLogEvent): Kind {
  if (fields.event === 'local-endpoint.relay-closed')
    return {
      of: fields.event,
      by: fields.by,
      ...(fields.failure === undefined ? {} : { failure: fields.failure }),
    };
  const { event, ...rest } = fields;
  return { of: event, ...rest };
}

export function limitEndpointLog(options: {
  readonly write: (
    fields: LocalEndpointLogEvent | Record<string, unknown>,
    message: string,
  ) => void;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (handle: unknown) => void;
}): LimitedEndpointLog {
  const now = options.now ?? Date.now;
  const setTimer =
    options.setTimer ??
    ((run: () => void, ms: number) => {
      const handle = setTimeout(run, ms);
      handle.unref();
      return handle;
    });
  const clearTimer =
    options.clearTimer ?? ((handle: unknown) => clearTimeout(handle as NodeJS.Timeout));
  let windowStart = Number.NEGATIVE_INFINITY;
  let flushTimer: unknown;
  const written = new Map<string, number>();
  const held = new Map<string, { readonly kind: Kind; count: number }>();

  const flush = () => {
    if (flushTimer !== undefined) clearTimer(flushTimer);
    flushTimer = undefined;
    for (const { kind, count } of held.values())
      options.write(
        { event: 'local-endpoint.held-back', ...kind, count },
        'the local endpoint held back log lines of one kind past their rate',
      );
    held.clear();
  };

  return {
    event(fields, message) {
      const at = now();
      if (at - windowStart >= ENDPOINT_LOG_WINDOW_MS) {
        flush();
        written.clear();
        windowStart = at;
      }
      const kind = kindOf(fields);
      const key = JSON.stringify(kind);
      const count = written.get(key) ?? 0;
      if (count < ENDPOINT_LOG_LINES_PER_KIND) {
        written.set(key, count + 1);
        options.write(fields, message);
        return;
      }
      const entry = held.get(key) ?? { kind, count: 0 };
      entry.count += 1;
      held.set(key, entry);
      flushTimer ??= setTimer(flush, windowStart + ENDPOINT_LOG_WINDOW_MS - at);
    },
    close: flush,
  };
}
