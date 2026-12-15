import { describe, expect, test } from 'vitest';
import { isLegacySharePath, sharedGitHubFileFromToken } from './legacy-share-link';

function tokenFor(sharedUrl: string, header: readonly number[] = [0x01]): string {
  const bytes = [...header, ...new TextEncoder().encode(sharedUrl)];
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

const FILE_URL = 'https://github.com/acme/handbook/blob/main/engineering/onboarding.md';

function fileTokenOfLength(length: number): string {
  for (let padding = 0; padding < length; padding++) {
    const token = tokenFor(`${FILE_URL}?p=${'a'.repeat(padding)}`);
    if (token.length === length) return token;
  }
  throw new Error(`no file token is ${length} characters long`);
}

describe('sharedGitHubFileFromToken', () => {
  test('reads the file a v1 link shared', () => {
    expect(sharedGitHubFileFromToken(tokenFor(FILE_URL))).toEqual({
      name: 'onboarding.md',
      url: FILE_URL,
    });
  });

  test('reads the file a v2 link shared, skipping its content-root header', () => {
    expect(sharedGitHubFileFromToken(tokenFor(FILE_URL, [0x02, 0x00, 0x01]))).toEqual({
      name: 'onboarding.md',
      url: FILE_URL,
    });
  });

  test('names a shared folder after its last segment, or the repository at its root', () => {
    expect(
      sharedGitHubFileFromToken(tokenFor('https://github.com/acme/handbook/tree/main/engineering'))
        ?.name,
    ).toBe('engineering');
    expect(
      sharedGitHubFileFromToken(tokenFor('https://github.com/acme/handbook/tree/main'))?.name,
    ).toBe('handbook');
  });

  test('shows a percent-encoded file name as people wrote it', () => {
    expect(
      sharedGitHubFileFromToken(
        tokenFor('https://github.com/acme/handbook/blob/release/2.0/Team%20notes.md'),
      ),
    ).toEqual({
      name: 'Team notes.md',
      url: 'https://github.com/acme/handbook/blob/release/2.0/Team%20notes.md',
    });
  });

  test('links www.github.com shares to github.com without a query or fragment', () => {
    expect(
      sharedGitHubFileFromToken(
        tokenFor('https://www.github.com/acme/handbook/blob/main/README.md?plain=1#intro'),
      )?.url,
    ).toBe('https://github.com/acme/handbook/blob/main/README.md');
  });

  test.each([
    ['another host', 'https://gitlab.com/acme/handbook/blob/main/README.md'],
    ['a GitHub Enterprise host', 'https://github.acme.dev/acme/handbook/blob/main/README.md'],
    ['plain http', 'http://github.com/acme/handbook/blob/main/README.md'],
    ['a script URL', 'javascript:alert(1)'],
    ['credentials in the URL', 'https://me:pw@github.com/acme/handbook/blob/main/README.md'],
    ['a repository page', 'https://github.com/acme/handbook'],
    ['a file link with no file', 'https://github.com/acme/handbook/blob/main'],
    ['an issue page', 'https://github.com/acme/handbook/issues/1'],
    ['a malformed escape', 'https://github.com/acme/handbook/blob/main/%zz.md'],
    ['an escape that is not UTF-8', 'https://github.com/acme/handbook/blob/main/%FF.md'],
    ['a truncated UTF-8 escape', 'https://github.com/acme/handbook/blob/main/notes%C3'],
    ['an overlong UTF-8 escape', 'https://github.com/acme/handbook/blob/main/%C0%80.md'],
  ])('offers no file link for %s', (_label, sharedUrl) => {
    expect(sharedGitHubFileFromToken(tokenFor(sharedUrl))).toBeNull();
  });

  test.each([
    ['an unknown token version', tokenFor(FILE_URL, [0x03])],
    [
      'a token with a character outside base64url',
      `${tokenFor(FILE_URL).slice(0, 8)}.${tokenFor(FILE_URL).slice(9)}`,
    ],
    ['a token of impossible length', 'abcde'],
    ['an empty token', ''],
    ['a file token longer than 3984 characters', fileTokenOfLength(3986)],
  ])('offers no file link for %s', (_label, token) => {
    expect(sharedGitHubFileFromToken(token)).toBeNull();
  });

  test('still reads a file token of exactly 3984 characters', () => {
    expect(sharedGitHubFileFromToken(fileTokenOfLength(3984))).toEqual({
      name: 'onboarding.md',
      url: FILE_URL,
    });
  });
});

describe('isLegacySharePath', () => {
  test.each([
    ['/d/AWh0dHBz', true],
    ['/docs/overview', false],
    ['/download/cloud', false],
    ['/d', false],
  ])('%s is a legacy share page: %s', (pathname, expected) => {
    expect(isLegacySharePath(pathname)).toBe(expected);
  });
});
