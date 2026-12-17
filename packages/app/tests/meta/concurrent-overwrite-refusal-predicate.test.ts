import { describe, expect, it } from 'vitest';
import { isConcurrentOverwriteRefusal } from '../stress/_helpers/fixtures.ts';

function refusalError(status: number, code?: string): Error {
  const err: Error & { status?: number; code?: string } = new Error(
    `agent-write-md failed: ${status}`,
  );
  err.status = status;
  if (code !== undefined) err.code = code;
  return err;
}

describe('isConcurrentOverwriteRefusal', () => {
  it('retries a 409 carrying the CONCURRENT_OVERWRITE_REFUSED code', () => {
    expect(isConcurrentOverwriteRefusal(refusalError(409, 'CONCURRENT_OVERWRITE_REFUSED'))).toBe(
      true,
    );
  });

  it('refuses to retry a 409 carrying the DOCUMENT_IN_CONFLICT code', () => {
    expect(isConcurrentOverwriteRefusal(refusalError(409, 'DOCUMENT_IN_CONFLICT'))).toBe(false);
  });

  it('refuses to retry a 409 whose code never reached the error', () => {
    expect(isConcurrentOverwriteRefusal(refusalError(409))).toBe(false);
  });

  it('refuses to retry a non-409 carrying the refusal code', () => {
    expect(isConcurrentOverwriteRefusal(refusalError(500, 'CONCURRENT_OVERWRITE_REFUSED'))).toBe(
      false,
    );
  });

  it('refuses to retry a plain object that is not an Error', () => {
    expect(
      isConcurrentOverwriteRefusal({ status: 409, code: 'CONCURRENT_OVERWRITE_REFUSED' }),
    ).toBe(false);
  });
});
