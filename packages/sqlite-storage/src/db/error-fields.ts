export interface DbErrorFields {
  readonly name: string;
  readonly message: string;
  readonly code?: string;
  readonly stack?: string;
}

function isDrizzleQueryError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as { query?: unknown }).query === 'string' &&
    Array.isArray((error as { params?: unknown }).params)
  );
}

export function dbErrorFields(error: unknown): DbErrorFields {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && isDrizzleQueryError(current); depth += 1) {
    const cause = (current as { cause?: unknown }).cause;
    if (cause === undefined) {
      return {
        name: 'DrizzleQueryError',
        message: 'query failed (message withheld: it carries the bound parameters)',
      };
    }
    current = cause;
  }

  if (isDrizzleQueryError(current)) {
    return {
      name: 'DrizzleQueryError',
      message: 'query failed (message withheld: it carries the bound parameters)',
    };
  }

  if (current instanceof Error) {
    const code = (current as { code?: unknown }).code;
    return {
      name: current.name,
      message: current.message,
      ...(typeof code === 'string' ? { code } : {}),
      ...(current.stack === undefined ? {} : { stack: current.stack }),
    };
  }
  return { name: 'NonError', message: String(current) };
}

export class RedactedDbError extends Error {
  readonly code: string | undefined;

  constructor(fields: DbErrorFields) {
    super(fields.message);
    this.name = fields.name;
    this.code = fields.code;
    if (fields.stack !== undefined) this.stack = fields.stack;
  }
}

export function redactDbError(error: unknown): RedactedDbError {
  return new RedactedDbError(dbErrorFields(error));
}
