import { createOtelLogStream } from '@inkeep/openknowledge-server/telemetry';
import { context, trace } from '@opentelemetry/api';
import type { DestinationStream } from 'pino';
import pino from 'pino';

function otelMixin(): Record<string, unknown> {
  const span = trace.getSpan(context.active());
  if (!span) return {};
  const ctx = span.spanContext();
  return {
    trace_id: ctx.traceId,
    span_id: ctx.spanId,
    trace_flags: ctx.traceFlags,
  };
}

export interface DaemonLogger {
  debug(obj: object, msg?: string): void;
  info(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
  error(obj: object, msg?: string): void;
}

function resolveLevel(): string {
  const configured = process.env.LOG_LEVEL;
  if (configured !== undefined && configured !== '') return configured;
  return process.env.NODE_ENV === 'test' ? 'silent' : 'info';
}

export function createDaemonLogger(
  name: string,
  opts?: { level?: string; destination?: DestinationStream },
): DaemonLogger {
  const options = { name, level: opts?.level ?? resolveLevel(), mixin: otelMixin };
  const otelStream =
    opts?.destination === undefined && options.level !== 'silent' ? createOtelLogStream() : null;
  const instance =
    opts?.destination === undefined
      ? otelStream === null
        ? pino(options)
        : pino(
            options,
            pino.multistream([
              { stream: process.stdout, level: options.level as pino.Level },
              { stream: otelStream, level: 'info' },
            ]),
          )
      : pino(options, opts.destination);
  return {
    debug: (obj, msg) => instance.debug(obj, msg),
    info: (obj, msg) => instance.info(obj, msg),
    warn: (obj, msg) => instance.warn(obj, msg),
    error: (obj, msg) => instance.error(obj, msg),
  };
}

const cache = new Map<string, DaemonLogger>();

export function getDaemonLogger(name: string): DaemonLogger {
  const cached = cache.get(name);
  if (cached !== undefined) return cached;
  const logger = createDaemonLogger(name);
  cache.set(name, logger);
  return logger;
}
