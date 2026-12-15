function driverError(error: unknown): { code?: string; message?: string } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 4; depth += 1) {
    if (current === null || typeof current !== 'object') return null;
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && candidate.code.startsWith('SQLITE_')) {
      return {
        code: candidate.code,
        ...(typeof candidate.message === 'string' ? { message: candidate.message } : {}),
      };
    }
    current = candidate.cause;
  }
  return null;
}

export function dbErrorCode(error: unknown): string | undefined {
  return driverError(error)?.code;
}

export class BrainIntegrityError extends Error {}

export function isCorruptDatabase(error: unknown): boolean {
  const code = dbErrorCode(error);
  return (
    error instanceof BrainIntegrityError ||
    code === 'SQLITE_NOTADB' ||
    code === 'SQLITE_CORRUPT' ||
    code?.startsWith('SQLITE_CORRUPT_') === true
  );
}

export function isBusyError(error: unknown): boolean {
  const code = dbErrorCode(error);
  if (code === undefined) return false;
  return code === 'SQLITE_BUSY' || code.startsWith('SQLITE_BUSY_') || code === 'SQLITE_LOCKED';
}

export function isUniqueViolation(error: unknown): boolean {
  const code = dbErrorCode(error);
  return code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY';
}

export function isForeignKeyViolation(error: unknown): boolean {
  return dbErrorCode(error) === 'SQLITE_CONSTRAINT_FOREIGNKEY';
}

export function uniqueViolationIndex(error: unknown): string | undefined {
  const message = driverError(error)?.message;
  if (message === undefined) return undefined;
  return /UNIQUE constraint failed: index '([^']+)'/.exec(message)?.[1];
}

export function isUniqueViolationOn(error: unknown, indexName: string): boolean {
  return isUniqueViolation(error) && uniqueViolationIndex(error) === indexName;
}

export function isDeterministicDataFailure(error: unknown): boolean {
  const code = dbErrorCode(error);
  if (code === undefined) return false;
  if (code === 'SQLITE_CONSTRAINT_UNIQUE' || code === 'SQLITE_CONSTRAINT_PRIMARYKEY') return true;
  return (
    code.startsWith('SQLITE_CONSTRAINT') ||
    code === 'SQLITE_MISMATCH' ||
    code === 'SQLITE_TOOBIG' ||
    code === 'SQLITE_RANGE'
  );
}

const CAPACITY_MESSAGE = /database or disk is full/i;

export function isCapacityFailure(error: unknown): boolean {
  if (dbErrorCode(error) === 'SQLITE_FULL') return true;
  return error instanceof Error && CAPACITY_MESSAGE.test(error.message);
}

export function isAccessRefusedError(error: unknown): boolean {
  return dbErrorCode(error) === 'SQLITE_AUTH';
}

export function isClosedHandleError(error: unknown): boolean {
  if (error instanceof Error && /database connection is not open/i.test(error.message)) return true;
  return dbErrorCode(error) === 'SQLITE_ABORT';
}

export class BrainDbBusyError extends Error {
  readonly code = 'CLOUD_DB_BUSY';

  constructor(waitedMs: number, cause: unknown) {
    super(`could not acquire the SQLite write lock within ${waitedMs}ms`);
    this.name = 'ProjectDbBusyError';
    this.cause = cause;
  }
}

export class DerivedTransactionWriteError extends Error {
  readonly entity: string;

  constructor(entity: string) {
    super(
      `A derived transaction declared a ${entity} write; only derived projections may commit through one`,
    );
    this.name = 'DerivedTransactionWriteError';
    this.entity = entity;
  }
}
