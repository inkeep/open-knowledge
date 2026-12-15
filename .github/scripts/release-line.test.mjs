import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import {
  isBetaTagOf,
  isStableTagOf,
  lineMajor,
  lineTagsNewestFirst,
  releaseTagMajor,
} from './release-line.mjs';

const scratch = mkdtempSync(join(tmpdir(), 'release-line-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

let files = 0;
const lineFile = (content) => {
  files += 1;
  const path = join(scratch, `release-line-${files}.json`);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
  return path;
};
const TAGS = { stable: 'latest', beta: 'beta' };

describe('the release line file', () => {
  test('the committed file declares the v1 line, with dist-tags npm accepts', () => {
    expect(lineMajor()).toBe(1);
  });

  test('a later line is one field away', () => {
    expect(lineMajor(lineFile({ major: 1, npmDistTags: TAGS }))).toBe(1);
    expect(
      lineMajor(lineFile({ major: 0, npmDistTags: { stable: 'v0-latest', beta: 'v0-beta' } })),
    ).toBe(0);
  });

  test.each([
    ['no major', { npmDistTags: TAGS }, /major is undefined/],
    ['a negative major', { major: -1, npmDistTags: TAGS }, /major is -1/],
    ['a fractional major', { major: 0.5, npmDistTags: TAGS }, /major is 0.5/],
    ['a string major', { major: '0', npmDistTags: TAGS }, /major is "0"/],
    ['no dist-tags', { major: 0 }, /npmDistTags must map/],
    [
      'a dist-tag npm reads as a semver range',
      { major: 0, npmDistTags: { stable: 'v0', beta: 'beta' } },
      /stable is "v0"/,
    ],
    [
      'a wildcard dist-tag',
      { major: 0, npmDistTags: { stable: 'latest', beta: 'x' } },
      /beta is "x"/,
    ],
    [
      'a bare version dist-tag',
      { major: 0, npmDistTags: { stable: '12', beta: 'beta' } },
      /stable is "12"/,
    ],
    [
      'a dist-tag with repeated v before a version',
      { major: 0, npmDistTags: { stable: 'vv1', beta: 'beta' } },
      /stable is "vv1"/,
    ],
    [
      'a v-prefixed wildcard dist-tag',
      { major: 0, npmDistTags: { stable: 'latest', beta: 'vx' } },
      /beta is "vx"/,
    ],
    [
      'an upper-case dist-tag',
      { major: 0, npmDistTags: { stable: 'Latest', beta: 'beta' } },
      /stable is "Latest"/,
    ],
    [
      'one dist-tag for both channels',
      { major: 0, npmDistTags: { stable: 'beta', beta: 'beta' } },
      /both the stable and the beta/,
    ],
    [
      'a channel it does not know',
      { major: 0, npmDistTags: { ...TAGS, next: 'next' } },
      /channels this reader does not know: next/,
    ],
    [
      'a key it does not know',
      { major: 0, npmDistTags: TAGS, minor: 3 },
      /keys this reader does not know: minor/,
    ],
    ['not an object', [0], /must hold a JSON object/],
  ])('refuses %s', (_, content, message) => {
    expect(() => lineMajor(lineFile(content))).toThrow(message);
  });

  test('refuses a file that is not JSON', () => {
    expect(() => lineMajor(lineFile('{ major: 0 '))).toThrow(/is not JSON/);
  });
});

describe('release tags and their major', () => {
  test.each([
    ['v0.89.22', 0],
    ['v0.89.23-beta.4', 0],
    ['refs/tags/v1.0.0', 1],
    ['v12.3.4-beta.0', 12],
    ['v0.90.0-cloud.3', null],
    ['v0.90.0-rc.1', null],
    ['0.89.22', null],
    ['v1', null],
    ['', null],
  ])('%s is major %s', (tag, major) => {
    expect(releaseTagMajor(tag)).toBe(major);
  });

  test('stable and beta tags are told apart within a major, and a Cloud tag is neither', () => {
    expect(isStableTagOf('v0.89.22', 0)).toBe(true);
    expect(isStableTagOf('v0.89.22', 1)).toBe(false);
    expect(isStableTagOf('v0.89.23-beta.0', 0)).toBe(false);
    expect(isBetaTagOf('v0.89.23-beta.0', 0)).toBe(true);
    expect(isBetaTagOf('v1.0.0-beta.0', 0)).toBe(false);
    expect(isStableTagOf('v0.90.0-cloud.3', 0)).toBe(false);
    expect(isBetaTagOf('v0.90.0-cloud.3', 0)).toBe(false);
  });
});

describe('the tags of one line, newest first', () => {
  const listed = [
    'v0.89.23',
    'v0.89.23-beta.1',
    'v0.89.23-beta.0',
    'v0.89.22',
    'v0.90.0-cloud.3',
    'v0.9.0',
  ].join('\n');
  const reads = [];
  const read = (args) => {
    reads.push(args);
    return `${listed}\n`;
  };

  test('asks git for that major only, newest version first, and keeps only exact release tags', () => {
    expect(lineTagsNewestFirst({ major: 0, cwd: '/repo', read })).toEqual({
      stable: ['v0.89.23', 'v0.89.22', 'v0.9.0'],
      beta: ['v0.89.23-beta.1', 'v0.89.23-beta.0'],
    });
    expect(reads.at(-1)).toEqual(['tag', '--list', 'v0.*', '--sort=-version:refname']);
  });

  test('refuses a major that is not a non-negative integer', () => {
    for (const major of [null, undefined, -1, 1.5, '0']) {
      expect(() => lineTagsNewestFirst({ major, read })).toThrow(/non-negative integer/);
    }
  });
});
