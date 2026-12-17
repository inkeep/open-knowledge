import { expect, test } from 'vitest';
import { ifMatchSatisfied, ifNoneMatchMatches, unmatchedIfRange } from './asset-conditional.ts';

const ETAG = `"sha256-${'a'.repeat(64)}"`;
const OTHER = `"sha256-${'b'.repeat(64)}"`;

test.each([
  [null, undefined, false, true],
  ['*', undefined, false, false],
  ['*', undefined, true, true],
  [ETAG, undefined, true, false],
  [ETAG, ETAG, true, true],
  [`W/${ETAG}`, ETAG, true, false],
  [ETAG, `W/${ETAG}`, true, false],
  ['"a,b"', '"a,b"', true, true],
  [`W/${OTHER}, "a,b", ${ETAG}`, ETAG, true, true],
  [`${OTHER}, *`, ETAG, true, false],
  [`invalid${ETAG}`, ETAG, true, false],
  [`${ETAG}, broken`, ETAG, true, false],
  ['', ETAG, true, false],
] as const)(
  'If-Match %s with tag %s and existence %s gives %s',
  (header, etag, exists, expected) => {
    expect(ifMatchSatisfied(header, etag, exists)).toBe(expected);
  },
);

test.each([
  ['no header', null, false],
  ['the exact tag', ETAG, true],
  ['a weak form of the tag', `W/${ETAG}`, true],
  ['the wildcard', '*', true],
  ['a list holding the tag', `${OTHER}, ${ETAG}`, true],
  ['a list of weak tags holding the tag', `W/${OTHER},W/${ETAG}`, true],
  ['a different tag', OTHER, false],
  ['an empty value', '', false],
  ['an unquoted tag', `sha256-${'a'.repeat(64)}`, false],
  ['a tag that only shares a prefix', `"sha256-${'a'.repeat(63)}"`, false],
  ['a list with no matching member', `${OTHER}, "x"`, false],
])('If-None-Match with %s matches: %s', (_name, header, expected) => {
  expect(ifNoneMatchMatches(header, ETAG)).toBe(expected);
});

test.each([
  ['no header', null, undefined],
  ['the exact strong tag', ETAG, undefined],
  ['a weak form of the tag', `W/${ETAG}`, `W/${ETAG}`],
  ['a different tag', OTHER, OTHER],
  ['an HTTP date', 'Wed, 21 Oct 2015 07:28:00 GMT', 'Wed, 21 Oct 2015 07:28:00 GMT'],
])('If-Range with %s passes on: %s', (_name, header, expected) => {
  expect(unmatchedIfRange(header, ETAG)).toBe(expected);
});

test('a weak server tag never satisfies If-Range, so the validator passes on', () => {
  expect(unmatchedIfRange(`W/${ETAG}`, `W/${ETAG}`)).toBe(`W/${ETAG}`);
});

test('a weak server tag compares by its opaque tag, so a strong client tag matches it', () => {
  expect(ifNoneMatchMatches(ETAG, `W/${ETAG}`)).toBe(true);
});
