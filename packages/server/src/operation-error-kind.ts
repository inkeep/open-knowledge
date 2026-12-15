const SQLITE_ERROR_KINDS = [
  'sqlite-abort',
  'sqlite-auth',
  'sqlite-busy',
  'sqlite-cantopen',
  'sqlite-constraint',
  'sqlite-corrupt',
  'sqlite-empty',
  'sqlite-error',
  'sqlite-format',
  'sqlite-full',
  'sqlite-internal',
  'sqlite-interrupt',
  'sqlite-io',
  'sqlite-locked',
  'sqlite-mismatch',
  'sqlite-misuse',
  'sqlite-nolfs',
  'sqlite-nomem',
  'sqlite-notadb',
  'sqlite-notfound',
  'sqlite-perm',
  'sqlite-protocol',
  'sqlite-range',
  'sqlite-readonly',
  'sqlite-schema',
  'sqlite-toobig',
] as const;

const SQLITE_RESULT_KINDS = {
  SQLITE_ABORT: 'sqlite-abort',
  SQLITE_AUTH: 'sqlite-auth',
  SQLITE_BUSY: 'sqlite-busy',
  SQLITE_CANTOPEN: 'sqlite-cantopen',
  SQLITE_CONSTRAINT: 'sqlite-constraint',
  SQLITE_CORRUPT: 'sqlite-corrupt',
  SQLITE_EMPTY: 'sqlite-empty',
  SQLITE_ERROR: 'sqlite-error',
  SQLITE_FORMAT: 'sqlite-format',
  SQLITE_FULL: 'sqlite-full',
  SQLITE_INTERNAL: 'sqlite-internal',
  SQLITE_INTERRUPT: 'sqlite-interrupt',
  SQLITE_IOERR: 'sqlite-io',
  SQLITE_LOCKED: 'sqlite-locked',
  SQLITE_MISMATCH: 'sqlite-mismatch',
  SQLITE_MISUSE: 'sqlite-misuse',
  SQLITE_NOLFS: 'sqlite-nolfs',
  SQLITE_NOMEM: 'sqlite-nomem',
  SQLITE_NOTADB: 'sqlite-notadb',
  SQLITE_NOTFOUND: 'sqlite-notfound',
  SQLITE_PERM: 'sqlite-perm',
  SQLITE_PROTOCOL: 'sqlite-protocol',
  SQLITE_RANGE: 'sqlite-range',
  SQLITE_READONLY: 'sqlite-readonly',
  SQLITE_SCHEMA: 'sqlite-schema',
  SQLITE_TOOBIG: 'sqlite-toobig',
} as const satisfies Readonly<Record<`SQLITE_${string}`, (typeof SQLITE_ERROR_KINDS)[number]>>;

type SqlitePrimaryCode = keyof typeof SQLITE_RESULT_KINDS;

const CLOUDFLARE_ERROR_KINDS = [
  'durable-object-code-updated',
  'durable-object-storage-reset',
  'durable-object-reset',
  'durable-object-overloaded',
  'durable-object-account-overloaded',
  'durable-object-transient',
  'durable-object-other',
  'network-connection-lost',
  'cloudflare-internal',
  'cross-request-io',
  'socket-closed',
  'request-hung',
  'rpc-method-missing',
] as const;
export type CloudflareErrorKind = (typeof CLOUDFLARE_ERROR_KINDS)[number];
const CLOUDFLARE_KIND_SET: ReadonlySet<string> = new Set(CLOUDFLARE_ERROR_KINDS);

export function isCloudflareErrorKind(value: unknown): value is CloudflareErrorKind {
  return typeof value === 'string' && CLOUDFLARE_KIND_SET.has(value);
}

const RPC_METHOD_MISSING = /^The RPC receiver does not implement the method "/;

export function isRpcMethodMissing(error: unknown): boolean {
  return (
    error instanceof Error && error.name === 'TypeError' && RPC_METHOD_MISSING.test(error.message)
  );
}

const CLOUDFLARE_MESSAGE_KINDS: ReadonlyArray<readonly [RegExp, CloudflareErrorKind]> = [
  [
    /^(?:Durable Object reset because its code was updated|The Durable Object's code has been updated)\b/,
    'durable-object-code-updated',
  ],
  [/\bDurable Object storage\b.*\bcaused object to be reset\b/, 'durable-object-storage-reset'],
  [/^Durable Object is overloaded\b/, 'durable-object-overloaded'],
  [
    /^Your account is (?:generating too much load on Durable Objects|doing too many concurrent storage operations)\b/,
    'durable-object-account-overloaded',
  ],
  [/^Cannot resolve Durable Object due to transient issue\b/, 'durable-object-transient'],
  [/^Network connection lost\b/, 'network-connection-lost'],
  [/^internal error; reference = /, 'cloudflare-internal'],
  [/^Cannot perform I\/O on behalf of a different request\b/, 'cross-request-io'],
  [/^The socket connection is closed or was already taken\b/, 'socket-closed'],
  [
    /^The Workers runtime canceled this request because it detected that your Worker's code had hung\b/,
    'request-hung',
  ],
  [/^(?:The )?Durable Object\b.*\breset\b/, 'durable-object-reset'],
  [/^(?:The )?Durable Object\b/, 'durable-object-other'],
];

export function cloudflareMessageKind(message: string): CloudflareErrorKind | undefined {
  return CLOUDFLARE_MESSAGE_KINDS.find(([pattern]) => pattern.test(message))?.[1];
}

export const OPERATION_ERROR_KINDS = [
  'syntax',
  'type',
  'range',
  'aborted',
  'timeout',
  ...SQLITE_ERROR_KINDS,
  'sqlite-other',
  ...CLOUDFLARE_ERROR_KINDS,
  'invalid-response',
  'unknown',
] as const;
export type OperationErrorKind = (typeof OPERATION_ERROR_KINDS)[number];

const INVALID_RESPONSE_ERROR = 'InvalidResponseError';

export class InvalidResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = INVALID_RESPONSE_ERROR;
  }
}

export function sqliteResultCode(message: string): string | undefined {
  const match = /: (SQLITE_[A-Z_]+)(?: \(extended: (SQLITE_[A-Z_]+)\))?$/.exec(message);
  return match ? (match[2] ?? match[1]) : undefined;
}

function isSqlitePrimaryCode(code: string): code is SqlitePrimaryCode {
  return Object.hasOwn(SQLITE_RESULT_KINDS, code);
}

function sqliteResultKind(code: string): OperationErrorKind | undefined {
  const primary = /^SQLITE_[A-Z]+/.exec(code)?.[0];
  if (primary === undefined) return undefined;
  return isSqlitePrimaryCode(primary) ? SQLITE_RESULT_KINDS[primary] : 'sqlite-other';
}

export function classifyOperationError(error: unknown): OperationErrorKind {
  try {
    if (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string') {
      const kind = sqliteResultKind(error.code);
      if (kind !== undefined) return kind;
    }
    if (error instanceof Error) {
      const code = sqliteResultCode(error.message);
      if (code !== undefined) return sqliteResultKind(code) ?? 'sqlite-other';
      if (error.name === 'SyntaxError') return 'syntax';
      if (isRpcMethodMissing(error)) return 'rpc-method-missing';
      if (error.name === 'TypeError') return 'type';
      if (error.name === 'RangeError') return 'range';
      if (error.name === 'AbortError') return 'aborted';
      if (error.name === 'TimeoutError') return 'timeout';
      if (error.name === INVALID_RESPONSE_ERROR) return 'invalid-response';
      const { message } = error;
      const cloudflare = cloudflareMessageKind(message);
      if (cloudflare !== undefined) return cloudflare;
      if (Reflect.get(error, 'durableObjectReset') === true) return 'durable-object-reset';
    }
  } catch {
    return 'unknown';
  }
  return 'unknown';
}
