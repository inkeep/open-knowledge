import { describe, expect, test } from 'vitest';
import { skillFileLivePath } from '../constants/cc1.ts';
import {
  decodeHrefPathSegment,
  encodeHrefPath,
  encodeHrefPathSegment,
  resolveInternalHrefPath,
} from './resolve-internal-href.ts';

describe('resolveInternalHrefPath', () => {
  test('resolves same-directory relative links', () => {
    expect(resolveInternalHrefPath('./other', 'notes')).toEqual({
      documentPath: 'other',
      anchor: null,
    });
    expect(resolveInternalHrefPath('./other.md', 'notes')).toEqual({
      documentPath: 'other.md',
      anchor: null,
    });
    expect(resolveInternalHrefPath('sibling.md', 'notes')).toEqual({
      documentPath: 'sibling.md',
      anchor: null,
    });
  });

  test('resolves links relative to nested source docs', () => {
    expect(resolveInternalHrefPath('../overview.md', 'folder/page')).toEqual({
      documentPath: 'overview.md',
      anchor: null,
    });
    expect(resolveInternalHrefPath('../sibling/other.md', 'folder/page')).toEqual({
      documentPath: 'sibling/other.md',
      anchor: null,
    });
  });

  test('preserves anchors and the page extension while stripping query strings', () => {
    expect(resolveInternalHrefPath('./page.md#section', 'notes')).toEqual({
      documentPath: 'page.md',
      anchor: 'section',
    });
    expect(resolveInternalHrefPath('./page.md?q=1#frag', 'notes')).toEqual({
      documentPath: 'page.md',
      anchor: 'frag',
    });
  });

  test('keeps an .mdx extension', () => {
    expect(resolveInternalHrefPath('./other.mdx', 'notes')).toEqual({
      documentPath: 'other.mdx',
      anchor: null,
    });
    expect(resolveInternalHrefPath('../sibling/component.mdx', 'folder/page')).toEqual({
      documentPath: 'sibling/component.mdx',
      anchor: null,
    });
    expect(resolveInternalHrefPath('./page.mdx#section', 'notes')).toEqual({
      documentPath: 'page.mdx',
      anchor: 'section',
    });
  });

  test('returns null for external and anchor-only hrefs', () => {
    expect(resolveInternalHrefPath('https://example.com', 'notes')).toBeNull();
    expect(resolveInternalHrefPath('mailto:foo@bar.com', 'notes')).toBeNull();
    expect(resolveInternalHrefPath('//example.com/page', 'notes')).toBeNull();
    expect(resolveInternalHrefPath('#section', 'notes')).toBeNull();
  });

  test('resolves root-absolute hrefs from the content root', () => {
    expect(resolveInternalHrefPath('/absolute/path.md', 'notes')).toEqual({
      documentPath: 'absolute/path.md',
      anchor: null,
    });
    expect(resolveInternalHrefPath('/absolute/path#intro', 'notes')).toEqual({
      documentPath: 'absolute/path',
      anchor: 'intro',
    });
  });

  test('returns null when relative traversal would escape the content root', () => {
    expect(resolveInternalHrefPath('../../escape.md', 'folder/page')).toBeNull();
    expect(resolveInternalHrefPath('../../../way-out.md', 'deep/a/b')).toBeNull();
  });

  describe('percent-encoded hrefs', () => {
    test('decodes %20 in a relative href to reach the real doc', () => {
      expect(resolveInternalHrefPath('./Agent%20Memory.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/Agent Memory.md',
        anchor: null,
      });
    });

    test('decodes root-absolute encoded hrefs from the content root', () => {
      expect(resolveInternalHrefPath('/blogs/drafts/Agent%20Memory.md', 'notes')).toEqual({
        documentPath: 'blogs/drafts/Agent Memory.md',
        anchor: null,
      });
    });

    test('preserves the anchor while decoding the path portion', () => {
      expect(resolveInternalHrefPath('./Agent%20Memory.md#usage', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/Agent Memory.md',
        anchor: 'usage',
      });
    });

    test('decodes parens, hash, and ampersand escapes in filenames', () => {
      expect(
        resolveInternalHrefPath('./team%20plan%20%28draft%29%20%231.md', 'notes/index'),
      ).toEqual({
        documentPath: 'notes/team plan (draft) #1.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./R%26D%20notes.md', 'notes/index')).toEqual({
        documentPath: 'notes/R&D notes.md',
        anchor: null,
      });
    });

    test('decodes non-ASCII escapes', () => {
      expect(resolveInternalHrefPath('./caf%C3%A9.md', 'notes/index')).toEqual({
        documentPath: 'notes/café.md',
        anchor: null,
      });
    });

    test('an escaped extension dot still refuses the href as an asset', () => {
      expect(resolveInternalHrefPath('./file%2Epdf', 'notes/index')).toBeNull();
      expect(resolveInternalHrefPath('/assets/photo%2Ejpg', 'notes/index')).toBeNull();
      expect(resolveInternalHrefPath('./file.pdf', 'notes/index')).toBeNull();
    });

    test('an escaped dot in a markdown filename still resolves as a doc', () => {
      expect(resolveInternalHrefPath('./v1%2E2%20notes.md', 'notes/index')).toEqual({
        documentPath: 'notes/v1.2 notes.md',
        anchor: null,
      });
    });

    test('%2F never becomes a path separator', () => {
      expect(resolveInternalHrefPath('./a%2Fb.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/a%2Fb.md',
        anchor: null,
      });
    });

    test('%2F-bearing escapes cannot pop above the content root', () => {
      expect(resolveInternalHrefPath('./..%2F..%2Fescape.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/..%2F..%2Fescape.md',
        anchor: null,
      });
    });

    test('%5C never becomes a path separator', () => {
      expect(resolveInternalHrefPath('./a%5Cb.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/a%5Cb.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./..%5C..%5Cwin.md', 'docs/a/b')).toEqual({
        documentPath: 'docs/a/..%5C..%5Cwin.md',
        anchor: null,
      });
    });

    test('encoded dot-segments stay data — they never become traversal', () => {
      expect(resolveInternalHrefPath('./%2E%2E/secret.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/%2E%2E/secret.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./%2E/secret.md', 'blogs/drafts/index')).toEqual({
        documentPath: 'blogs/drafts/%2E/secret.md',
        anchor: null,
      });
    });

    test('an encoded NUL stays literal', () => {
      expect(resolveInternalHrefPath('./bad%00name.md', 'notes/index')).toEqual({
        documentPath: 'notes/bad%00name.md',
        anchor: null,
      });
    });

    test('an escaped doc extension is stripped, not carried into the documentPath', () => {
      expect(resolveInternalHrefPath('./meeting%2Emd', 'notes/index')).toEqual({
        documentPath: 'notes/meeting.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./meeting%2Emdx', 'notes/index')).toEqual({
        documentPath: 'notes/meeting.mdx',
        anchor: null,
      });
    });

    test('a dotted file name is a file, never a traversal', () => {
      expect(resolveInternalHrefPath('./...md', 'notes/index.md')).toEqual({
        documentPath: 'notes/...md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./..md', 'notes/index.md')).toEqual({
        documentPath: 'notes/..md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./.md', 'notes/index.md')).toEqual({
        documentPath: 'notes/.md',
        anchor: null,
      });
    });

    test('a colon decodes rather than being refused', () => {
      expect(resolveInternalHrefPath('./notes%3A2026.md', 'notes/index')).toEqual({
        documentPath: 'notes/notes:2026.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./D%3Aplan.md', 'notes/index')).toEqual({
        documentPath: 'notes/D:plan.md',
        anchor: null,
      });
    });

    test('escaped octets decode exactly once', () => {
      expect(resolveInternalHrefPath('./100%2520done.md', 'notes/index')).toEqual({
        documentPath: 'notes/100%20done.md',
        anchor: null,
      });
    });

    test('malformed escapes fall back to the raw bytes without throwing', () => {
      expect(resolveInternalHrefPath('./100%ZZ.md', 'notes/index')).toEqual({
        documentPath: 'notes/100%ZZ.md',
        anchor: null,
      });
      expect(resolveInternalHrefPath('./50%.md', 'notes/index')).toEqual({
        documentPath: 'notes/50%.md',
        anchor: null,
      });
    });
  });

  describe('skill bundle relative references (§8.3)', () => {
    for (const scope of ['global', 'project'] as const) {
      test(`references/setup.md from a ${scope} SKILL.md → the reference doc`, () => {
        const base = skillFileLivePath(scope, 'demo', 'SKILL.md');
        expect(resolveInternalHrefPath('references/setup.md', base)).toEqual({
          documentPath: skillFileLivePath(scope, 'demo', 'references/setup.md'),
          anchor: null,
        });
      });
      test(`a sibling link from a ${scope} reference resolves within references/`, () => {
        const base = skillFileLivePath(scope, 'demo', 'references/setup.md');
        expect(resolveInternalHrefPath('anti-patterns.md', base)).toEqual({
          documentPath: skillFileLivePath(scope, 'demo', 'references/anti-patterns.md'),
          anchor: null,
        });
      });
    }
  });
});

describe('encodeHrefPathSegment', () => {
  const names = [
    'Agent Memory',
    'team plan (draft) #1',
    'R&D notes',
    "don't panic!",
    'café résumé',
    '100%20done',
    '..',
    '.',
    'plain',
  ];

  for (const name of names) {
    test(`round-trips ${JSON.stringify(name)}`, () => {
      expect(decodeHrefPathSegment(encodeHrefPathSegment(name))).toBe(name);
    });
  }

  test('does not round-trip a separator-bearing name — by design', () => {
    expect(decodeHrefPathSegment(encodeHrefPathSegment('a/b'))).toBe('a%2Fb');
    expect(decodeHrefPathSegment(encodeHrefPathSegment('a\\b'))).toBe('a%5Cb');
  });

  test('never emits a character that terminates a bare link destination', () => {
    for (const name of names) {
      if (name === '.' || name === '..') continue;
      expect(encodeHrefPathSegment(name)).not.toMatch(/[ ()#?]/);
    }
  });

  test('keeps `/` as hierarchy and leaves traversal markers structural', () => {
    expect(encodeHrefPath('../a b/c#d')).toBe('../a%20b/c%23d');
  });
});
