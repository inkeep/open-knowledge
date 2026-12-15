import { describe, expect, test } from 'vitest';
import { classifyUploadErrno } from './upload-errors.ts';

function withCode(code: string): NodeJS.ErrnoException {
  const err = new Error(`mock ${code}`) as NodeJS.ErrnoException;
  err.code = code;
  return err;
}

describe('classifyUploadErrno', () => {
  test('ENOSPC → urn:openknowledge:error:storage-full', () => {
    expect(classifyUploadErrno(withCode('ENOSPC'))).toBe('urn:openknowledge:error:storage-full');
  });

  test('EDQUOT → urn:openknowledge:error:storage-full (quota exceeded behaves like full)', () => {
    expect(classifyUploadErrno(withCode('EDQUOT'))).toBe('urn:openknowledge:error:storage-full');
  });

  test('EROFS → urn:openknowledge:error:storage-readonly', () => {
    expect(classifyUploadErrno(withCode('EROFS'))).toBe('urn:openknowledge:error:storage-readonly');
  });

  test('EACCES → urn:openknowledge:error:storage-readonly', () => {
    expect(classifyUploadErrno(withCode('EACCES'))).toBe(
      'urn:openknowledge:error:storage-readonly',
    );
  });

  test('EPERM → urn:openknowledge:error:storage-readonly', () => {
    expect(classifyUploadErrno(withCode('EPERM'))).toBe('urn:openknowledge:error:storage-readonly');
  });

  test('EIO → urn:openknowledge:error:storage-error (generic disk I/O fallback)', () => {
    expect(classifyUploadErrno(withCode('EIO'))).toBe('urn:openknowledge:error:storage-error');
  });

  test('unknown errno → urn:openknowledge:error:storage-error (default branch)', () => {
    expect(classifyUploadErrno(withCode('ESOMETHINGWEIRD'))).toBe(
      'urn:openknowledge:error:storage-error',
    );
  });

  test('error with no code field → urn:openknowledge:error:storage-error', () => {
    const err = new Error('no code at all') as NodeJS.ErrnoException;
    expect(classifyUploadErrno(err)).toBe('urn:openknowledge:error:storage-error');
  });
});
