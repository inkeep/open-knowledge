export const CAUSE_CODE = /^(?:[A-Z][A-Z0-9_]{0,31}|[0-9][A-Z0-9]{4})$/;
const ERRNO_CODE = /^E[A-Z0-9]{1,31}$/;

function ownCode(cause: unknown): unknown {
  return typeof cause === 'object' && cause !== null && 'code' in cause ? cause.code : undefined;
}

export function boundedCauseCode(cause: unknown): string | undefined {
  const code = ownCode(cause);
  return typeof code === 'string' && CAUSE_CODE.test(code) ? code : undefined;
}

export function boundedErrnoCode(cause: unknown): string | undefined {
  const code = ownCode(cause);
  return typeof code === 'string' && ERRNO_CODE.test(code) ? code : undefined;
}

export function errnoCodeOrUnknown(cause: unknown): string {
  return boundedErrnoCode(cause) ?? 'unknown';
}
