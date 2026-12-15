import { describe, expect, test } from 'vitest';
import { execToolConfig } from './definitions/exec.ts';

const description = execToolConfig.description;

describe('the exec description stays true about files', () => {
  test('it says exec cannot write binary bytes', () => {
    expect(description).toMatch(/Binary writes[^.\n]* are unavailable\./);
  });

  test('it no longer says binary files are unavailable, since exec lists, moves and reads them', () => {
    expect(description).not.toMatch(/Binary files, `ln`/);
  });
});
