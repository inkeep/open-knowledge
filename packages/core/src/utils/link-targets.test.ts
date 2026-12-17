import { describe, expect, test } from 'vitest';
import { skillFileLivePath } from '../constants/cc1.ts';
import {
  buildAbsoluteMarkdownHref,
  buildRelativeMarkdownHref,
  classifyMarkdownHref,
  classifyWikiLinkTarget,
  extractAssetExtension,
  htmlAttributeUrl,
  resolveAssetBrainPath,
} from './link-targets.ts';
import { resolveInternalHrefPath } from './resolve-internal-href.ts';

describe('classifyMarkdownHref', () => {
  test('returns null for empty hrefs', () => {
    expect(classifyMarkdownHref('', 'docs/index')).toBeNull();
  });

  test('classifies internal document hrefs', () => {
    expect(classifyMarkdownHref('./guide.md#install', 'docs/index.md')).toEqual({
      kind: 'doc',
      documentPath: 'docs/guide.md',
      anchor: 'install',
    });
  });

  test('classifies anchor-only hrefs', () => {
    expect(classifyMarkdownHref('#intro', 'docs/index')).toEqual({
      kind: 'anchor',
      anchor: 'intro',
    });
  });

  test('returns null for empty anchor-only hrefs', () => {
    expect(classifyMarkdownHref('#', 'docs/index')).toBeNull();
  });

  test('classifies external hrefs', () => {
    expect(classifyMarkdownHref('https://example.com/docs', 'docs/index')).toEqual({
      kind: 'external',
      url: 'https://example.com/docs',
    });
  });

  test('classifies protocol-relative hrefs as external', () => {
    expect(classifyMarkdownHref('//cdn.example.com/lib.js', 'docs/index')).toEqual({
      kind: 'external',
      url: '//cdn.example.com/lib.js',
    });
  });

  test('classifies root-absolute document hrefs as internal docs', () => {
    expect(classifyMarkdownHref('/docs/guide.md#install', 'notes/readme.md')).toEqual({
      kind: 'doc',
      documentPath: 'docs/guide.md',
      anchor: 'install',
    });
  });

  test('classifies non-markdown relative paths as asset', () => {
    expect(classifyMarkdownHref('./meeting.pdf', 'docs/notes')).toEqual({
      kind: 'asset',
      url: './meeting.pdf',
      ext: 'pdf',
      literal: false,
    });
  });

  test('an escaped extension dot still classifies as an asset', () => {
    expect(classifyMarkdownHref('./meeting%2Epdf', 'docs/notes')).toEqual({
      kind: 'asset',
      url: './meeting%2Epdf',
      ext: 'pdf',
      literal: false,
    });
    expect(resolveAssetBrainPath('./meeting%2Epdf', 'docs/notes', { literal: false })).toBe(
      'docs/meeting.pdf',
    );
  });

  test.each([
    ['c%23-snippets.py', 'notes/c#-snippets.py'],
    ['what%3F.py', 'notes/what?.py'],
    ['./nested%23dir/what%3F%2Epy', 'notes/nested#dir/what?.py'],
  ])('resolves encoded asset name %s', (href, brainPath) => {
    expect(classifyMarkdownHref(href, 'notes/index')).toEqual({
      kind: 'asset',
      url: href,
      ext: 'py',
      literal: false,
    });
    expect(resolveAssetBrainPath(href, 'notes/index', { literal: false })).toBe(brainPath);
  });

  test.each(['#heading', '?download=1'])('ignores real asset URL suffix %s', (suffix) => {
    const href = `./snippet.py${suffix}`;
    expect(classifyMarkdownHref(href, 'notes/index')).toEqual({
      kind: 'asset',
      url: href,
      ext: 'py',
      literal: false,
    });
    expect(resolveAssetBrainPath(href, 'notes/index', { literal: false })).toBe('notes/snippet.py');
  });

  test('a doc link names the file with the extension the link wrote', () => {
    expect(classifyMarkdownHref('./guide.mdx', 'docs/index.md')).toEqual({
      kind: 'doc',
      documentPath: 'docs/guide.mdx',
      anchor: null,
    });
  });

  test('a doc link that writes no extension names the path as written', () => {
    expect(classifyMarkdownHref('./guide', 'docs/index.md')).toEqual({
      kind: 'doc',
      documentPath: 'docs/guide',
      anchor: null,
    });
  });

  test('HTTPS URL with asset extension stays external (not asset)', () => {
    expect(classifyMarkdownHref('https://example.com/doc.pdf', 'docs/index')).toEqual({
      kind: 'external',
      url: 'https://example.com/doc.pdf',
    });
  });

  test('root-absolute path with asset extension is an asset', () => {
    expect(classifyMarkdownHref('/docs/file.pdf', 'notes/readme')).toEqual({
      kind: 'asset',
      url: '/docs/file.pdf',
      ext: 'pdf',
      literal: false,
    });
  });

  test('skill bundle ref from a SKILL doc resolves into the skill dir (§8.2)', () => {
    expect(
      classifyMarkdownHref('references/setup.md', '.openknowledge/skills/demo/SKILL.md'),
    ).toEqual({
      kind: 'doc',
      documentPath: '.openknowledge/skills/demo/references/setup.md',
      anchor: null,
    });
    expect(
      classifyMarkdownHref('references/setup#usage', '.openknowledge/skills/demo/SKILL.md'),
    ).toEqual({
      kind: 'doc',
      documentPath: '.openknowledge/skills/demo/references/setup',
      anchor: 'usage',
    });
    expect(classifyMarkdownHref('scripts/run', '.openknowledge/skills/demo/SKILL.md')).toEqual({
      kind: 'doc',
      documentPath: '.openknowledge/skills/demo/scripts/run',
      anchor: null,
    });
  });

  test('a link from a global skill file names the linked file with its extension', () => {
    expect(
      classifyMarkdownHref('./deck.mdx#intro', '__skill__/global/demo/references/notes.md'),
    ).toEqual({
      kind: 'doc',
      documentPath: '__skill__/global/demo/references/deck.mdx',
      anchor: 'intro',
    });
    expect(classifyMarkdownHref('references/deck.mdx', '__skill__/global/demo')).toEqual({
      kind: 'doc',
      documentPath: '__skill__/global/demo/references/deck.mdx',
      anchor: null,
    });
  });

  test('decodes percent-escapes in doc hrefs', () => {
    expect(classifyMarkdownHref('./Agent%20Memory.md', 'blogs/drafts/index.md')).toEqual({
      kind: 'doc',
      documentPath: 'blogs/drafts/Agent Memory.md',
      anchor: null,
    });
  });

  test('malformed escapes classify as a doc with the raw bytes, without throwing', () => {
    expect(classifyMarkdownHref('./100%ZZ.md', 'docs/index.md')).toEqual({
      kind: 'doc',
      documentPath: 'docs/100%ZZ.md',
      anchor: null,
    });
  });

  test('bundle overlay is narrow: non-skill source is unaffected', () => {
    expect(classifyMarkdownHref('references/setup.md', 'docs/index')?.documentPath).not.toBe(
      '.openknowledge/skills/docs/references/setup',
    );
  });
});

describe('classifyWikiLinkTarget', () => {
  test('returns null for empty targets', () => {
    expect(classifyWikiLinkTarget('', 'anchor')).toBeNull();
  });

  test('classifies document wiki targets', () => {
    expect(classifyWikiLinkTarget('guides/install', 'intro')).toEqual({
      kind: 'doc',
      documentPath: 'guides/install',
      anchor: 'intro',
    });
  });

  test('classifies external wiki targets', () => {
    expect(classifyWikiLinkTarget('https://example.com/docs', 'section')).toEqual({
      kind: 'external',
      url: 'https://example.com/docs#section',
    });
  });

  test('classifies image wiki targets as assets', () => {
    expect(classifyWikiLinkTarget('/docs/public/Wide.png', null)).toEqual({
      kind: 'asset',
      url: '/docs/public/Wide.png',
      ext: 'png',
      literal: true,
    });
  });

  test('wiki asset targets carry literal: true so consumers inherit the plane', () => {
    const wiki = classifyWikiLinkTarget('100%20done.png', null);
    expect(wiki).toEqual({ kind: 'asset', url: '100%20done.png', ext: 'png', literal: true });
    const markdown = classifyMarkdownHref('./100%20done.png', 'notes/readme');
    expect(markdown).toEqual({
      kind: 'asset',
      url: './100%20done.png',
      ext: 'png',
      literal: false,
    });
    if (wiki?.kind !== 'asset' || markdown?.kind !== 'asset') throw new Error('expected assets');
    expect(resolveAssetBrainPath(wiki.url, 'notes/readme', { literal: wiki.literal })).toBe(
      'notes/100%20done.png',
    );
    expect(resolveAssetBrainPath(markdown.url, 'notes/readme', { literal: markdown.literal })).toBe(
      'notes/100 done.png',
    );
  });

  test('wiki targets are literal doc names — percent-escapes are never decoded', () => {
    expect(classifyWikiLinkTarget('Agent%20Memory', null)).toEqual({
      kind: 'doc',
      documentPath: 'Agent%20Memory',
      anchor: null,
    });
  });
});

describe('resolveAssetBrainPath', () => {
  test('same-dir asset resolves to sourceDoc-dir/basename', () => {
    expect(resolveAssetBrainPath('./meeting.pdf', 'notes/readme', { literal: false })).toBe(
      'notes/meeting.pdf',
    );
  });

  test('parent-relative asset walks up one dir', () => {
    expect(resolveAssetBrainPath('../shared.pdf', 'notes/sub/readme', { literal: false })).toBe(
      'notes/shared.pdf',
    );
  });

  test('subdir-relative asset descends into sub', () => {
    expect(resolveAssetBrainPath('./assets/photo.png', 'docs/guide', { literal: false })).toBe(
      'docs/assets/photo.png',
    );
  });

  test('path escape above project root returns null', () => {
    expect(
      resolveAssetBrainPath('../../etc/passwd', 'notes/readme', { literal: false }),
    ).toBeNull();
  });

  test('strips anchor from returned path', () => {
    expect(resolveAssetBrainPath('./meeting.pdf#page=3', 'notes/readme', { literal: false })).toBe(
      'notes/meeting.pdf',
    );
  });

  test('server-absolute path is treated as project-root-relative (2026-04-24b)', () => {
    expect(resolveAssetBrainPath('/docs/file.pdf', 'notes/readme', { literal: false })).toBe(
      'docs/file.pdf',
    );
    expect(resolveAssetBrainPath('/vale_15.m4v', 'notes/readme', { literal: false })).toBe(
      'vale_15.m4v',
    );
    expect(resolveAssetBrainPath('/sub/dir/photo.png', 'docs/guide', { literal: false })).toBe(
      'sub/dir/photo.png',
    );
  });

  test('server-absolute path still refuses escape attempts', () => {
    expect(resolveAssetBrainPath('/../etc/passwd', 'notes/readme', { literal: false })).toBeNull();
    expect(
      resolveAssetBrainPath('/docs/../../../etc/passwd', 'notes/readme', { literal: false }),
    ).toBeNull();
  });

  test('HTTPS URL returns null', () => {
    expect(
      resolveAssetBrainPath('https://example.com/doc.pdf', 'notes/readme', { literal: false }),
    ).toBeNull();
  });

  test('source doc at root — `..` pop fails', () => {
    expect(resolveAssetBrainPath('../escape.pdf', 'readme', { literal: false })).toBeNull();
  });

  test('empty href returns null', () => {
    expect(resolveAssetBrainPath('', 'notes/readme', { literal: false })).toBeNull();
  });

  test('decodes percent-escapes in asset hrefs', () => {
    expect(
      resolveAssetBrainPath('./design%20spec.pdf', 'blogs/drafts/index', { literal: false }),
    ).toBe('blogs/drafts/design spec.pdf');
  });

  test('%2F in an asset href stays literal data under the source dir', () => {
    expect(
      resolveAssetBrainPath('..%2F..%2Fetc%2Fpasswd.pdf', 'notes/readme', { literal: false }),
    ).toBe('notes/..%2F..%2Fetc%2Fpasswd.pdf');
  });

  test('%5C in an asset href stays literal data under the source dir', () => {
    expect(resolveAssetBrainPath('..%5C..%5Cwindows.pdf', 'notes/readme', { literal: false })).toBe(
      'notes/..%5C..%5Cwindows.pdf',
    );
  });

  test('a literal asset target keeps its percent sequences undecoded', () => {
    expect(resolveAssetBrainPath('100%20done.png', 'notes/readme', { literal: true })).toBe(
      'notes/100%20done.png',
    );
  });

  test('a literal asset target never resolves to its decoded neighbour', () => {
    expect(resolveAssetBrainPath('100%20done.png', 'notes/readme', { literal: true })).not.toBe(
      'notes/100 done.png',
    );
    expect(resolveAssetBrainPath('100%20done.png', 'notes/readme', { literal: false })).toBe(
      'notes/100 done.png',
    );
  });

  test('malformed escapes fall back to the raw asset path without throwing', () => {
    expect(resolveAssetBrainPath('./100%ZZ.pdf', 'notes/readme', { literal: false })).toBe(
      'notes/100%ZZ.pdf',
    );
  });
});

describe('buildRelativeMarkdownHref', () => {
  test('builds same-directory hrefs with dot prefix', () => {
    expect(buildRelativeMarkdownHref('notes/index.md', 'notes/guide.md', 'intro')).toBe(
      './guide.md#intro',
    );
  });

  test('builds parent-relative hrefs across directories', () => {
    expect(buildRelativeMarkdownHref('guides/nested/page.md', 'guides/install.md', null)).toBe(
      '../install.md',
    );
  });

  test('writes the target path as given, whatever its extension', () => {
    expect(buildRelativeMarkdownHref('docs/index.md', 'docs/guide.mdx')).toBe('./guide.mdx');
    expect(buildRelativeMarkdownHref('docs/index.md', 'docs/README')).toBe('./README');
  });

  test('encodes a target name that cannot appear literally in a destination', () => {
    expect(buildRelativeMarkdownHref('blogs/drafts/index.md', 'blogs/drafts/Agent Memory.md')).toBe(
      './Agent%20Memory.md',
    );
  });

  test('keeps traversal markers structural while encoding the name', () => {
    expect(buildRelativeMarkdownHref('guides/nested/page.md', 'guides/Install Guide.md')).toBe(
      '../Install%20Guide.md',
    );
  });

  test('leaves the anchor byte-for-byte, matching the resolver', () => {
    expect(buildRelativeMarkdownHref('notes/index.md', 'notes/My Doc.md', 'a b')).toBe(
      './My%20Doc.md#a b',
    );
  });

  test.each(['Agent Memory', 'team plan (draft) #1', 'Q&A', 'café', "it's here", '100% done'])(
    'round-trips %j back through the resolver',
    (name) => {
      const href = buildRelativeMarkdownHref('blogs/drafts/index.md', `blogs/drafts/${name}.md`);
      expect(resolveInternalHrefPath(href, 'blogs/drafts/index.md')).toEqual({
        documentPath: `blogs/drafts/${name}.md`,
        anchor: null,
      });
    },
  );
});

describe('buildAbsoluteMarkdownHref', () => {
  test('builds a root-absolute href from a full path, adding no extension', () => {
    expect(buildAbsoluteMarkdownHref('wiki/modules/tasks.md')).toBe('/wiki/modules/tasks.md');
    expect(buildAbsoluteMarkdownHref('guides/widget.mdx')).toBe('/guides/widget.mdx');
    expect(buildAbsoluteMarkdownHref('raw/LICENSE')).toBe('/raw/LICENSE');
  });

  test('appends an anchor when given', () => {
    expect(buildAbsoluteMarkdownHref('docs/guide.md', 'install')).toBe('/docs/guide.md#install');
  });

  test('encodes each segment while keeping `/` as hierarchy', () => {
    expect(buildAbsoluteMarkdownHref('blogs/my drafts/Agent Memory.md')).toBe(
      '/blogs/my%20drafts/Agent%20Memory.md',
    );
  });

  test('round-trips a space-bearing path back through the resolver', () => {
    const href = buildAbsoluteMarkdownHref('blogs/drafts/Agent Memory.md');
    expect(resolveInternalHrefPath(href, 'anywhere/else.md')).toEqual({
      documentPath: 'blogs/drafts/Agent Memory.md',
      anchor: null,
    });
  });
});

describe('/<skill-name> targets', () => {
  test('resolves to a sibling skill from a project skill body', () => {
    expect(classifyMarkdownHref('/graphics', '.agents/skills/brand/SKILL.md')).toEqual({
      kind: 'doc',
      documentPath: '.agents/skills/graphics/SKILL.md',
      anchor: null,
    });
  });

  test('resolves from a bundle reference too, against the skill root', () => {
    expect(classifyMarkdownHref('/gslides', '.claude/skills/brand/references/tone.md')).toEqual({
      kind: 'doc',
      documentPath: '.claude/skills/gslides/SKILL.md',
      anchor: null,
    });
  });

  test('a nested path is a path, not a skill name', () => {
    const target = classifyMarkdownHref('/a/b', '.agents/skills/brand/SKILL.md');
    expect(target?.kind === 'doc' ? target.documentPath : null).not.toBe(
      '.agents/skills/a/SKILL.md',
    );
  });

  test('a percent-encoded skill name still names the sibling skill', () => {
    expect(classifyMarkdownHref('/my%20skill', '.agents/skills/brand/SKILL.md')).toEqual({
      kind: 'doc',
      documentPath: '.agents/skills/my skill/SKILL.md',
      anchor: null,
    });
  });

  test('outside a skill it stays an ordinary path', () => {
    const target = classifyMarkdownHref('/graphics', 'notes/index');
    expect(target?.kind === 'doc' ? target.documentPath : null).not.toBe(
      '.agents/skills/graphics/SKILL.md',
    );
  });
});

describe('percent-encoded hrefs decode on every classify branch', () => {
  for (const scope of ['global', 'project'] as const) {
    test(`an encoded skill-bundle ref from a ${scope} SKILL.md decodes`, () => {
      const base = skillFileLivePath(scope, 'demo', 'SKILL.md');
      expect(classifyMarkdownHref('references/my%20ref.md', base)).toEqual({
        kind: 'doc',
        documentPath: skillFileLivePath(scope, 'demo', 'references/my ref.md'),
        anchor: null,
      });
    });
  }

  test('the anchor is returned verbatim, not decoded', () => {
    expect(
      classifyMarkdownHref('./Agent%20Memory.md#section%20two', 'blogs/drafts/index.md'),
    ).toEqual({
      kind: 'doc',
      documentPath: 'blogs/drafts/Agent Memory.md',
      anchor: 'section%20two',
    });
  });
});

describe('a stored file name that ends in whitespace', () => {
  test('a raw HTML attribute drops only C0 controls and ASCII spaces at its ends, so a name padded with no-break spaces keeps them', () => {
    expect(htmlAttributeUrl('\u00a0shot.png\u202f')).toBe('\u00a0shot.png\u202f');
    expect(htmlAttributeUrl('\u0000 shot.png\t\u001f')).toBe('shot.png');
  });

  test('a markdown destination keeps the whitespace in the asset path while the kind ignores it', () => {
    expect(classifyMarkdownHref('shot.png ', 'notes/readme')).toEqual({
      kind: 'asset',
      url: 'shot.png ',
      ext: 'png',
      literal: false,
    });
    expect(extractAssetExtension('shot.PNG\u00a0')).toBe('png');
    expect(resolveAssetBrainPath('shot.png ', 'notes/readme', { literal: false })).toBe(
      'notes/shot.png ',
    );
    expect(resolveAssetBrainPath('/shot.png%20', 'notes/readme', { literal: false })).toBe(
      'shot.png ',
    );
  });

  test('whitespace around a scheme, a protocol-relative host or an anchor still names no project path', () => {
    expect(
      resolveAssetBrainPath(' https://example.com/a.png ', 'notes/readme', { literal: false }),
    ).toBeNull();
    expect(resolveAssetBrainPath(' //host/a.png', 'notes/readme', { literal: false })).toBeNull();
    expect(resolveAssetBrainPath(' #top', 'notes/readme', { literal: false })).toBeNull();
    expect(resolveAssetBrainPath('   ', 'notes/readme', { literal: false })).toBeNull();
  });
});
