import { describe, expect, test } from 'vitest';
import { jsonMarkdown, prettyJson } from './tool-output-format';

describe('prettyJson', () => {
  test('a payload too large to parse cheaply is left alone', () => {
    const huge = `{"items":[${'"x",'.repeat(60_000)}"x"]}`;
    expect(huge.length).toBeGreaterThan(200_000);
    expect(prettyJson(huge)).toBeNull();
  });
});

describe('jsonMarkdown', () => {
  test('widens the fence past a line that would close it', () => {
    expect(jsonMarkdown('```')).toBe('````json\n```\n````');
  });
});
