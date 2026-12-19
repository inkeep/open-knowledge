import { describe, expect, test } from 'vitest';
import {
  artifactLinkHash,
  assetLinkHash,
  commentThreadLinkHash,
  documentLinkHash,
  folderLinkHash,
  formatDocRoute,
  isSameDocRoute,
  isValidDocRouteName,
  parseDocRoute,
} from './doc-route.ts';
import { newPagePath, storedDocumentPath } from './document-path.ts';

function doc(
  path: string,
  extra: { thread?: string | null; message?: string | null; anchor?: string | null } = {},
) {
  return {
    kind: 'doc',
    path,
    thread: extra.thread ?? null,
    message: extra.message ?? null,
    anchor: extra.anchor ?? null,
  };
}

const pathHash = (path: string, anchor?: string | null) =>
  documentLinkHash(storedDocumentPath(path), anchor);

describe('document links', () => {
  test('a document link keeps its folders and encodes each name', () => {
    expect(pathHash('plans/Q4 roadmap.md')).toBe('#/plans/Q4%20roadmap.md');
    expect(pathHash('a#b/c?d&e.mdx')).toBe('#/a%23b/c%3Fd%26e.mdx');
  });

  test('a new page link names the file the page will be written to', () => {
    expect(documentLinkHash(newPagePath('guides/setup'))).toBe('#/guides/setup.md');
    expect(documentLinkHash(newPagePath('guides/setup', '.mdx'))).toBe('#/guides/setup.mdx');
  });

  test('a lone surrogate in a document name becomes a replacement character', () => {
    expect(pathHash('n\uDC00')).toBe('#/n%EF%BF%BD');
  });

  test('an anchor is encoded once after the page', () => {
    expect(pathHash('p.md', 'my heading')).toBe('#/p.md#my%20heading');
    expect(pathHash('p.md', 'a?b#c')).toBe('#/p.md#a%3Fb%23c');
  });

  test('a folder link ends with a slash and the project root is #/', () => {
    expect(folderLinkHash('docs/sub')).toBe('#/docs/sub/');
    expect(folderLinkHash('/docs/sub/')).toBe('#/docs/sub/');
    expect(folderLinkHash('')).toBe('#/');
  });

  test('an attachment link names the file under the attachment route', () => {
    expect(assetLinkHash('img/a b.png')).toBe('#/__asset__/img/a%20b.png');
  });

  test('a thread link names only the thread, under the content root', () => {
    expect(commentThreadLinkHash('t 1')).toBe('#/?thread=t%201');
  });

  test('a link to one message of a thread names both, and reads back to both', () => {
    const link = commentThreadLinkHash('t 1', 'm&2');
    expect(link).toBe('#/?thread=t%201&message=m%262');
    expect(parseDocRoute(link)).toEqual({
      kind: 'root',
      thread: 't 1',
      message: 'm&2',
      anchor: null,
    });
    expect(isSameDocRoute(link, commentThreadLinkHash('t 1', 'm&3'))).toBe(false);
  });

  test('a message without its thread is not part of the address', () => {
    expect(parseDocRoute('#/plan.md?message=m')).toEqual(doc('plan.md'));
  });
});

describe('file paths round-trip through an address', () => {
  test.each([
    'plain',
    'folder/page',
    'deep/nested/folder/page',
    'name with spaces',
    'sec#ret',
    'what?',
    '100% done',
    'a&b=c',
    'Café',
    'Café',
    '日本語/ページ',
    'emoji 🎉',
    'literal %2F text',
    'name.md',
    '...',
    'a.b',
  ])('%s', (path) => {
    expect(parseDocRoute(pathHash(path))).toEqual(doc(path));
  });

  test.each([
    ['.private.md', '#/.private.md'],
    ['notes..v2.md', '#/notes..v2.md'],
    ['planning .md', '#/planning%20.md'],
    ['planning.md', '#/planning.md'],
    ['guides/setup.md', '#/guides/setup.md'],
    ['beta.md.md', '#/beta.md.md'],
    ['tool.py', '#/tool.py'],
    ['README', '#/README'],
    ['settings.md', '#/settings.md'],
    ['notes/plan.mdx', '#/notes/plan.mdx'],
  ])('%s is addressed as %s and parses back to the same path', (path, hash) => {
    expect(pathHash(path)).toBe(hash);
    expect(parseDocRoute(hash)).toEqual(doc(path));
  });

  test('a path and its anchor both round-trip', () => {
    expect(parseDocRoute(pathHash('folder/x?y#z.md', 'My heading'))).toEqual(
      doc('folder/x?y#z.md', { anchor: 'My heading' }),
    );
  });

  test('a bare name and the same name with its extension are different addresses', () => {
    expect(parseDocRoute('#/guides/setup')).toEqual(doc('guides/setup'));
    expect(parseDocRoute('#/guides/setup.md')).toEqual(doc('guides/setup.md'));
    expect(isSameDocRoute('#/guides/setup', '#/guides/setup.md')).toBe(false);
  });

  test('NFC and NFD spellings stay distinct pages', () => {
    expect(parseDocRoute('#/Caf%C3%A9')).toEqual(doc('Café'));
    expect(parseDocRoute('#/Cafe%CC%81')).toEqual(doc('Café'));
  });

  test('case and extensions are kept exactly as written', () => {
    expect(parseDocRoute('#/SHARED')).toEqual(doc('SHARED'));
    expect(parseDocRoute('#/notes.md')).toEqual(doc('notes.md'));
  });
});

describe('parsing splits on raw delimiters before decoding', () => {
  test('an encoded # or ? stays inside the name', () => {
    expect(parseDocRoute('#/sec%23ret')).toEqual(doc('sec#ret'));
    expect(parseDocRoute('#/a%3Fb?thread=t#h')).toEqual(doc('a?b', { thread: 't', anchor: 'h' }));
  });

  test('the first raw # starts the anchor and later ones belong to it', () => {
    expect(parseDocRoute('#/a#b#c')).toEqual(doc('a', { anchor: 'b#c' }));
  });

  test('a ? after the anchor belongs to the anchor, not the query', () => {
    expect(parseDocRoute('#/doc#h?thread=t')).toEqual(doc('doc', { anchor: 'h?thread=t' }));
  });

  test('a double-encoded slash decodes once to the literal text %2F', () => {
    expect(parseDocRoute('#/a%252Fb')).toEqual(doc('a%2Fb'));
  });

  test('the project root and a root thread link', () => {
    expect(parseDocRoute('#/')).toEqual({
      kind: 'root',
      thread: null,
      message: null,
      anchor: null,
    });
    expect(parseDocRoute('#/?thread=t')).toEqual({
      kind: 'root',
      thread: 't',
      message: null,
      anchor: null,
    });
  });

  test('a trailing slash names a folder', () => {
    expect(parseDocRoute('#/a/b/')).toEqual({
      kind: 'folder',
      folderPath: 'a/b',
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test('something that is not a page address is not parsed', () => {
    expect(parseDocRoute('')).toBeNull();
    expect(parseDocRoute('#settings')).toBeNull();
    expect(parseDocRoute('#install')).toBeNull();
    expect(parseDocRoute('/a/b')).toBeNull();
  });
});

describe('a broken or unsafe address is refused', () => {
  test.each([
    ['a malformed escape', '#/a%ZZ/b'],
    ['a truncated UTF-8 escape', '#/a/%E0%A4%A'],
    ['an escaped lone surrogate', '#/a%ED%A0%80'],
    ['a raw lone surrogate', '#/a\uD800'],
    ['an encoded slash inside a name', '#/a%2Fb'],
    ['an encoded backslash inside a name', '#/a%5Cb'],
    ['a raw backslash', '#/a\\b'],
    ['an encoded dot-dot segment', '#/%2E%2E/secret'],
    ['a dot-dot segment', '#/../secret'],
    ['a dot-dot segment in the middle', '#/notes/../Secret Plan'],
    ['a dot segment', '#/./page'],
    ['an encoded NUL', '#/%00x'],
    ['an encoded newline', '#/a%0Ab'],
    ['an encoded DEL', '#/a%7F'],
    ['an empty segment', '#/a//b'],
    ['a leading empty segment', '#//a'],
    ['a folder with a doubled trailing slash', '#/a//'],
    ['a name over the length limit', `#/${'a'.repeat(4097)}`],
    ['a malformed name with a valid thread', '#/a%ZZ?thread=t'],
  ])('%s', (_label, hash) => {
    expect(parseDocRoute(hash)).toBeNull();
  });

  test('a name at the length limit is accepted', () => {
    const name = 'a'.repeat(4096);
    expect(parseDocRoute(`#/${name}`)).toEqual(doc(name));
  });

  test('a malformed or unsafe anchor is dropped and the page still opens', () => {
    expect(parseDocRoute('#/p#100%')).toEqual(doc('p'));
    expect(parseDocRoute('#/p#a%0Ab')).toEqual(doc('p'));
    expect(parseDocRoute(`#/p#${'h'.repeat(1025)}`)).toEqual(doc('p'));
  });
});

describe('reserved routes are recognized after decoding', () => {
  test('an attachment route', () => {
    expect(parseDocRoute('#/__asset__/img/x.png')).toEqual({
      kind: 'asset',
      assetPath: 'img/x.png',
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test('an escaped attachment prefix is still the attachment route, never a page', () => {
    expect(parseDocRoute('#/%5F%5Fasset%5F%5F/x.png')).toEqual({
      kind: 'asset',
      assetPath: 'x.png',
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test('an attachment route with no file or an unsafe path is refused', () => {
    expect(parseDocRoute('#/__asset__/')).toBeNull();
    expect(parseDocRoute('#/__asset__/../x.png')).toBeNull();
  });

  test('the skills route', () => {
    expect(parseDocRoute('#/__skills__')).toEqual({
      kind: 'skills',
      thread: null,
      message: null,
      anchor: null,
    });
    expect(parseDocRoute('#/%5F%5Fskills%5F%5F')).toEqual({
      kind: 'skills',
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test('a skills route with a page names that page in Skills Studio', () => {
    expect(parseDocRoute('#/__skills__/.claude/skills/run%20tests/SKILL#usage')).toEqual({
      kind: 'skills',
      documentPath: '.claude/skills/run tests/SKILL',
      thread: null,
      message: null,
      anchor: 'usage',
    });
  });

  test('a skills route naming an unsafe page is refused', () => {
    expect(parseDocRoute('#/__skills__/.agents/skills/../x/SKILL')).toBeNull();
    expect(parseDocRoute('#/__skills__/.agents//SKILL')).toBeNull();
  });

  test('a skill file route keeps its decoded segments', () => {
    expect(parseDocRoute('#/__skill-file__/project/run%20tests/references/a.md')).toEqual({
      kind: 'skill-file',
      segments: ['project', 'run tests', 'references', 'a.md'],
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test('a skill preview route keeps empty and slash-bearing segments', () => {
    expect(parseDocRoute('#/__skill-preview__/explore/owner%2Frepo/name//project')).toEqual({
      kind: 'skill-preview',
      segments: ['explore', 'owner/repo', 'name', '', 'project'],
      thread: null,
      message: null,
      anchor: null,
    });
  });

  test.each([
    ['#/__skill__/project/run%20tests', '__skill__/project/run tests'],
    ['#/__template__/meeting-notes', '__template__/meeting-notes'],
    ['#/__extskill__/owner/SKILL', '__extskill__/owner/SKILL'],
  ])('a managed page %s keeps its name and carries no file path', (hash, documentPath) => {
    expect(parseDocRoute(hash)).toEqual({
      kind: 'artifact',
      documentPath,
      thread: null,
      message: null,
      anchor: null,
    });
    expect(artifactLinkHash(documentPath)).toBe(hash);
  });

  test('a managed page keeps its anchor', () => {
    expect(artifactLinkHash('__skill__/global/review', 'usage')).toBe(
      '#/__skill__/global/review#usage',
    );
  });
});

describe('formatDocRoute is the canonical spelling of a parsed route', () => {
  test.each([
    '#/plans/Q4%20roadmap',
    '#/a%23b?thread=t#h',
    '#/a/b/',
    '#/',
    '#/__asset__/img/x.png',
    '#/__skills__',
    '#/__skill__/global/run%20tests',
    '#/guides/setup.md',
    '#/__skills__/.agents/skills/run%20tests/SKILL',
    '#/__skills__/.agents/skills/x/SKILL#usage',
    '#/__skill-file__/project/x/references/a.md',
    '#/__skill-preview__/explore/owner%2Frepo/name//project',
  ])('%s', (hash) => {
    const route = parseDocRoute(hash);
    expect(route).not.toBeNull();
    if (route) expect(formatDocRoute(route, route)).toBe(hash);
  });

  test('isSameDocRoute matches two spellings of one route and nothing else', () => {
    expect(isSameDocRoute('#/caf%C3%A9', '#/café')).toBe(true);
    expect(isSameDocRoute('#/%5F%5Fasset%5F%5F/x.png', '#/__asset__/x.png')).toBe(true);
    expect(isSameDocRoute('#/a', '#/a#h')).toBe(false);
    expect(isSameDocRoute('#/a%2Fb', '#/a/b')).toBe(false);
    expect(isSameDocRoute('#settings', '#settings')).toBe(true);
  });
});

describe('isValidDocRouteName', () => {
  test('accepts the names a page can have', () => {
    expect(isValidDocRouteName('folder/page')).toBe(true);
    expect(isValidDocRouteName('sec#ret?')).toBe(true);
  });

  test.each(['', 'a//b', 'a/', '../x', 'a/./b', 'a\\b', 'a\u0000', 'a\uD800', 'a'.repeat(4097)])(
    'refuses %j',
    (name) => {
      expect(isValidDocRouteName(name)).toBe(false);
    },
  );
});
