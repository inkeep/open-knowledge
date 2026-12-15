import { describe, expect, test } from 'vitest';
import { LoneFileSessionResultSchema } from './lone-file.ts';

const SESSION = {
  origin: 'http://127.0.0.1:52011',
  documentName: 'draft',
  fileName: 'draft.md',
  path: '/Users/someone/Desktop/draft.md',
};

describe('a lone-file window’s session facts', () => {
  test('name the session’s server on 127.0.0.1, the document and the file', () => {
    expect(LoneFileSessionResultSchema.parse(SESSION)).toEqual(SESSION);
  });

  test('are absent for a window that holds no lone file', () => {
    expect(LoneFileSessionResultSchema.parse(null)).toBeNull();
  });

  test('never name the server by another loopback name', () => {
    expect(
      LoneFileSessionResultSchema.safeParse({ ...SESSION, origin: 'http://localhost:52011' })
        .success,
    ).toBe(false);
  });
});
