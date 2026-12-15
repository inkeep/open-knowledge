const SQLITE_CORRUPT = 11;
const SQLITE_NOTADB = 26;
const PRIMARY_RESULT_CODE = 0xff;

export class CustodyTooNewError extends Error {
  readonly version: number;
  readonly supported: number;

  constructor(version: number, supported: number) {
    super(
      `custody database version ${version} is newer than this build supports (${supported}); update OpenKnowledge`,
    );
    this.name = 'CustodyTooNewError';
    this.version = version;
    this.supported = supported;
  }
}

export class CustodyOutdatedError extends Error {
  readonly version: number;

  constructor(version: number) {
    super(`custody database version ${version} is older than this build can upgrade`);
    this.name = 'CustodyOutdatedError';
    this.version = version;
  }
}

export class CustodyUnrecognizedError extends Error {
  readonly version: number;

  constructor(version: number, detail: string) {
    super(
      `custody database version ${version} does not have the schema this build knows: ${detail}`,
    );
    this.name = 'CustodyUnrecognizedError';
    this.version = version;
  }
}

export class CustodyIntegrityError extends Error {
  constructor(detail: string) {
    super(`custody database failed its integrity check: ${detail}`);
    this.name = 'CustodyIntegrityError';
  }
}

export function isDamagedCustody(error: unknown): boolean {
  if (error instanceof CustodyIntegrityError) return true;
  if (!(error instanceof Error)) return false;
  if ('errcode' in error && typeof error.errcode === 'number') {
    const primary = error.errcode & PRIMARY_RESULT_CODE;
    if (primary === SQLITE_CORRUPT || primary === SQLITE_NOTADB) return true;
  }
  return isDamagedCustody(error.cause);
}
