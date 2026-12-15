const STORM_ERROR_DEPTH = 4;
const STORM_ERROR_BREADTH = 16;
const STORM_ERROR_FIELDS = ['code', 'errno', 'syscall', 'address', 'port', 'status'] as const;
const STORM_EXCERPT_LENGTH = 2048;
const MALFORMED_RESPONSE_ERROR = 'MalformedResponseError';

interface MalformedOrpcResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: unknown;
}

function stormExcerpt(text: string) {
  return { length: text.length, excerpt: text.slice(0, STORM_EXCERPT_LENGTH) };
}

function isPlainValue(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return true;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function stormBody(body: unknown) {
  if (body === undefined) return { kind: 'none' as const };
  if (isPlainValue(body)) return { kind: 'json' as const, ...stormExcerpt(JSON.stringify(body)) };
  return { kind: 'opaque' as const, type: Object.prototype.toString.call(body).slice(8, -1) };
}

function stormMalformedResponse({ status, headers, body }: MalformedOrpcResponse) {
  return { status, headers: stormExcerpt(JSON.stringify(headers)), body: stormBody(body) };
}

export function stormError(error: unknown, depth = 0): object {
  if (!(error instanceof Error)) return { value: String(error) };
  const nested = depth < STORM_ERROR_DEPTH;
  return {
    name: error.name,
    message: error.message,
    stack: error.stack,
    ...Object.fromEntries(
      STORM_ERROR_FIELDS.flatMap((field) => {
        const value: unknown = Reflect.get(error, field);
        return value === undefined ? [] : [[field, value]];
      }),
    ),
    ...(error.name === MALFORMED_RESPONSE_ERROR && {
      malformedResponse: stormMalformedResponse(
        Reflect.get(error, 'response') as MalformedOrpcResponse,
      ),
    }),
    ...(error instanceof AggregateError && {
      errors: {
        count: error.errors.length,
        entries: nested
          ? error.errors
              .slice(0, STORM_ERROR_BREADTH)
              .map((entry: unknown) => stormError(entry, depth + 1))
          : { status: 'depth-limit' },
      },
    }),
    ...(error.cause !== undefined && {
      cause: nested ? stormError(error.cause, depth + 1) : { status: 'depth-limit' },
    }),
  };
}

export function stormProcessSample() {
  return {
    at: new Date().toISOString(),
    monotonicMs: performance.now(),
    pid: process.pid,
    cpuMicroseconds: process.cpuUsage(),
    memoryBytes: process.memoryUsage(),
    resourceUsage: process.resourceUsage(),
  };
}

export function stormObserve<T>(read: () => T) {
  const at = new Date().toISOString();
  const started = performance.now();
  try {
    const value = read();
    return { status: 'ok' as const, at, elapsedMs: performance.now() - started, value };
  } catch (error) {
    return {
      status: 'unavailable' as const,
      at,
      elapsedMs: performance.now() - started,
      error: stormError(error),
    };
  }
}
