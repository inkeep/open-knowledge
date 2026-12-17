import { serializeError } from './serialize-error.ts';

export interface RuntimeLogger {
  error(data: unknown, message: string): void;
  warn(data: unknown, message: string): void;
  info(data: unknown, message: string): void;
  debug(data: unknown, message: string): void;
}

export type RuntimeLoggerFactory = (name: string) => RuntimeLogger;

function debugEnabled(): boolean {
  const level = globalThis.process?.env?.LOG_LEVEL;
  return level === 'debug' || level === 'trace';
}

function plainError(error: Error): Record<string, unknown> {
  return { ...error, ...serializeError(error) };
}

function serializable(data: unknown): unknown {
  if (data instanceof Error) return plainError(data);
  if (typeof data !== 'object' || data === null || Array.isArray(data)) return data;
  if (!Object.values(data).some((value) => value instanceof Error)) return data;
  return Object.fromEntries(
    Object.entries(data).map(([key, value]) => [
      key,
      value instanceof Error ? plainError(value) : value,
    ]),
  );
}

export const consoleRuntimeLoggerFactory: RuntimeLoggerFactory = (name) => {
  const write = (level: 'error' | 'warn' | 'info' | 'debug', data: unknown, message: string) => {
    console[level]({ level, name, message }, serializable(data));
  };
  return {
    error: (data, message) => write('error', data, message),
    warn: (data, message) => write('warn', data, message),
    info: (data, message) => write('info', data, message),
    debug: (data, message) => {
      if (debugEnabled()) write('debug', data, message);
    },
  };
};

let factory: RuntimeLoggerFactory = consoleRuntimeLoggerFactory;

export function setRuntimeLoggerFactory(next: RuntimeLoggerFactory): RuntimeLoggerFactory {
  const previous = factory;
  factory = next;
  return previous;
}

export const LOG_PATH = 'docName';

function logFields(data: unknown): unknown {
  if (
    typeof data !== 'object' ||
    data === null ||
    !('documentPath' in data) ||
    data instanceof Error
  )
    return data;
  const { documentPath, ...fields } = data;
  return { [LOG_PATH]: documentPath, ...fields };
}

export function getLogger(name: string): RuntimeLogger {
  return {
    error: (data, message) => factory(name).error(logFields(data), message),
    warn: (data, message) => factory(name).warn(logFields(data), message),
    info: (data, message) => factory(name).info(logFields(data), message),
    debug: (data, message) => factory(name).debug(logFields(data), message),
  };
}
