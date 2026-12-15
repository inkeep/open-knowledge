import { describe, expect, test } from 'vitest';
import { isJsonContentType } from './json-media-type.ts';

describe('isJsonContentType', () => {
  test.each([
    ['application/json'],
    ['application/json; charset=utf-8'],
    ['APPLICATION/JSON'],
    ['Application/JSON'],
    ['  application/json  '],
    ['application/json ;charset=utf-8'],
    ['application/merge-patch+json'],
    ['application/json-patch+json'],
    ['application/vnd.api+json'],
  ])('admits %s', (contentType) => {
    expect(isJsonContentType(contentType)).toBe(true);
  });

  test.each([
    [undefined],
    [''],
    ['text/plain'],
    ['text/plain;charset=UTF-8'],
    ['multipart/form-data; boundary=x'],
    ['application/x-www-form-urlencoded'],
    ['application/jsonp'],
    ['application/+json'],
    ['text/json'],
    ['application/xml'],
  ])('refuses %s', (contentType) => {
    expect(isJsonContentType(contentType)).toBe(false);
  });
});
