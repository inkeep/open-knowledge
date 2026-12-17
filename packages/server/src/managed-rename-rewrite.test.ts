import {
  MarkdownManager,
  parseWikiLink,
  resolveAssetBrainPath,
  resolveInternalHrefPath,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  canonicalPathBeforeRename,
  createAssetMoveRewriteContext,
  createWikiRenameContext,
  removeAssetCover,
  removeAssetReferences,
  rewriteAssetCoverForMoves,
  rewriteAssetCoverForRename,
  rewriteAssetReferencesForMoves,
  rewriteAssetReferencesForRename,
  rewriteJsxSrcRefsForDocumentRename,
  rewriteMarkdownLinksForDocumentRename,
  rewriteOutboundMarkdownLinksForSourceMove,
  rewriteWikiLinksForDocumentRename,
  rewriteWikiLinksForRenameMap,
} from './managed-rename-rewrite.ts';
import { findWikiLinkAttrs, type PmJson } from './wiki-pm-json.test-helper.ts';

describe('rewriteWikiLinksForDocumentRename', () => {
  test('rewrites matching wiki-links while preserving alias and anchor', () => {
    expect(
      rewriteWikiLinksForDocumentRename(
        'See [[old#install|Install Guide]] and [[other]].\n',
        'old',
        'new',
      ),
    ).toEqual({
      markdown: 'See [[new#install|Install Guide]] and [[other]].\n',
      rewrites: 1,
    });
  });

  test('preserves padded alias bytes on rename', () => {
    expect(
      rewriteWikiLinksForDocumentRename('See [[old| Install Guide ]] here.\n', 'old', 'new'),
    ).toEqual({
      markdown: 'See [[new| Install Guide ]] here.\n',
      rewrites: 1,
    });
  });

  test('preserves escaped wiki-link brackets', () => {
    expect(rewriteWikiLinksForDocumentRename('See \\[[old]] here.\n', 'old', 'new')).toEqual({
      markdown: 'See \\[[old]] here.\n',
      rewrites: 0,
    });
  });

  test('ignores wiki-links inside tilde fences', () => {
    const markdown = ['~~~md', '[[old]]', '~~~', ''].join('\n');
    expect(rewriteWikiLinksForDocumentRename(markdown, 'old', 'new')).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('ignores wiki-links inside inline code spans', () => {
    expect(rewriteWikiLinksForDocumentRename('Check `[[old]]` inline.\n', 'old', 'new')).toEqual({
      markdown: 'Check `[[old]]` inline.\n',
      rewrites: 0,
    });
  });

  test('rewrites multiple wiki-links on the same line', () => {
    expect(
      rewriteWikiLinksForDocumentRename('[[old]] and [[old#s]] and [[old|alias]]\n', 'old', 'new'),
    ).toEqual({
      markdown: '[[new]] and [[new#s]] and [[new|alias]]\n',
      rewrites: 3,
    });
  });

  test('rewrites wiki-links after markdown prefixes', () => {
    const markdown = ['- [[old]]', '> [[old]]', '## [[old]]', ''].join('\n');
    expect(rewriteWikiLinksForDocumentRename(markdown, 'old', 'new')).toEqual({
      markdown: ['- [[new]]', '> [[new]]', '## [[new]]', ''].join('\n'),
      rewrites: 3,
    });
  });
});

describe('rewriteMarkdownLinksForDocumentRename', () => {
  test('rewrites matching internal inline markdown links while preserving text and title', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Install Guide](./old.md#install "Docs") and [Other](./other.md).\n',
        'notes.md',
        'old.md',
        'new.md',
      ),
    ).toEqual({
      markdown: 'See [Install Guide](./new.md#install "Docs") and [Other](./other.md).\n',
      rewrites: 1,
    });
  });

  test('rewrites a link whose label escapes closing brackets and keeps the label', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        `${String.raw`See [a\]\]b](a%5D%5Db.md).`}\n`,
        'notes.md',
        'a]]b.md',
        'renamed.md',
      ),
    ).toEqual({
      markdown: `${String.raw`See [a\]\]b](renamed.md).`}\n`,
      rewrites: 1,
    });
  });

  test('recomputes the relative href when the renamed document moves paths', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Overview](../old.md#section).\n',
        'folder/page.md',
        'old.md',
        'guides/new.md',
      ),
    ).toEqual({
      markdown: 'See [Overview](../guides/new.md#section).\n',
      rewrites: 1,
    });
  });

  test('leaves unsupported or non-matching link forms unchanged', () => {
    const markdown = [
      'See [External](https://example.com), [Anchor](#section), ![Image](./old.md), [Ref][old], [Other](./other.md), and [Match](../old.md).',
      '',
      '```md',
      '[Code](../old.md)',
      '```',
      '',
      'Inline `[Skip](../old.md)` stays literal.',
    ].join('\n');

    expect(
      rewriteMarkdownLinksForDocumentRename(markdown, 'folder/page.md', 'old.md', 'new.md'),
    ).toEqual({
      markdown: [
        'See [External](https://example.com), [Anchor](#section), ![Image](./old.md), [Ref][old], [Other](./other.md), and [Match](../new.md).',
        '',
        '```md',
        '[Code](../old.md)',
        '```',
        '',
        'Inline `[Skip](../old.md)` stays literal.',
      ].join('\n'),
      rewrites: 1,
    });
  });

  test('preserves query strings in markdown links', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [API](./old.md?tab=api#section).\n',
        'notes.md',
        'old.md',
        'new.md',
      ),
    ).toEqual({
      markdown: 'See [API](./new.md?tab=api#section).\n',
      rewrites: 1,
    });
  });

  test('preserves angle brackets around hrefs', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Spaced](<./old.md>).\n',
        'notes.md',
        'old.md',
        'new.md',
      ),
    ).toEqual({
      markdown: 'See [Spaced](<./new.md>).\n',
      rewrites: 1,
    });
  });

  test('preserves .mdx extension on markdown-link rewrite', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Component](./old.mdx#section).\n',
        'notes.md',
        'old.mdx',
        'new.mdx',
      ),
    ).toEqual({
      markdown: 'See [Component](./new.mdx#section).\n',
      rewrites: 1,
    });
  });

  test('preserves .mdx extension when renamed doc moves paths', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Overview](../old.mdx#section).\n',
        'folder/page.md',
        'old.mdx',
        'guides/new.mdx',
      ),
    ).toEqual({
      markdown: 'See [Overview](../guides/new.mdx#section).\n',
      rewrites: 1,
    });
  });

  test('preserves root-absolute doc href shape on target rename', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Root](/docs/old.md?tab=api#section).\n',
        'notes/source.md',
        'docs/old.md',
        'docs/new.md',
      ),
    ).toEqual({
      markdown: 'See [Root](/docs/new.md?tab=api#section).\n',
      rewrites: 1,
    });
  });

  test('preserves root-absolute href shape when target moves to a different directory', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        'See [Root](/docs/old.md).\n',
        'notes/source.md',
        'docs/old.md',
        'archive/reference.md',
      ),
    ).toEqual({
      markdown: 'See [Root](/archive/reference.md).\n',
      rewrites: 1,
    });
  });
});

describe('rewriteMarkdownLinksForDocumentRename — image refs (FR-7)', () => {
  test('cross-dir source-doc move recomputes bare-name image-ref to a `../` path', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![first draft](first-draft.png)\n',
      'docs/meeting-notes',
      'docs/meeting-notes',
      'archive/2026/meeting-notes',
    );
    expect(result).toEqual({
      markdown: '![first draft](../../docs/first-draft.png)\n',
      rewrites: 1,
    });
  });

  test('a source-doc move keeps an escaped backslash in the recomputed image path, so it names the same file', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      `${String.raw`![s](shot\\.png)`}\n`,
      'notes/readme',
      'notes/readme',
      'archive/readme',
    );
    expect(result).toEqual({
      markdown: `${String.raw`![s](../notes/shot\\.png)`}\n`,
      rewrites: 1,
    });
  });

  test('depth-decreasing source-doc move recomputes path with fewer `../`', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](photo.png)\n',
      'archive/2026/meeting',
      'archive/2026/meeting',
      'meeting',
    );
    expect(result).toEqual({
      markdown: '![alt](archive/2026/photo.png)\n',
      rewrites: 1,
    });
  });

  test('source-doc move into the asset directory shortens to bare name', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](./assets/photo.png)\n',
      'top-level',
      'top-level',
      'assets/top-level',
    );
    expect(result.markdown).toContain('photo.png');
    expect(result.markdown).not.toContain('./assets/photo.png');
    expect(result.rewrites).toBe(1);
  });

  test('absolute-path image refs are LEFT UNCHANGED — pre-F8 legacy guard', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](/docs/photo.png)\n',
      'docs/meeting-notes',
      'docs/meeting-notes',
      'archive/2026/meeting-notes',
    );
    expect(result).toEqual({
      markdown: '![alt](/docs/photo.png)\n',
      rewrites: 0,
    });
  });

  test('full-URL image refs left unchanged', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](https://cdn.example.com/photo.png)\n',
      'docs/meeting-notes',
      'docs/meeting-notes',
      'archive/2026/meeting-notes',
    );
    expect(result).toEqual({
      markdown: '![alt](https://cdn.example.com/photo.png)\n',
      rewrites: 0,
    });
  });

  test('protocol-relative image refs left unchanged', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](//cdn.example.com/photo.png)\n',
      'docs/meeting-notes',
      'docs/meeting-notes',
      'archive/2026/meeting-notes',
    );
    expect(result).toEqual({
      markdown: '![alt](//cdn.example.com/photo.png)\n',
      rewrites: 0,
    });
  });

  test('wiki-embed refs (`![[file]]`) NOT rewritten — D-K refs-only', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![[first-draft.png]] and ![[diagram.svg|alt]]\n',
      'docs/meeting-notes',
      'docs/meeting-notes',
      'archive/2026/meeting-notes',
    );
    expect(result).toEqual({
      markdown: '![[first-draft.png]] and ![[diagram.svg|alt]]\n',
      rewrites: 0,
    });
  });

  test('mixed wiki-embed + markdown-image + doc-link in one body — only the latter two rewrite', () => {
    const md =
      '# Meeting\n\n![[wiki-embed.png]] and ![plain](md-image.png) and [other doc](./other.md)\n';
    const result = rewriteMarkdownLinksForDocumentRename(
      md,
      'docs/meeting',
      'docs/meeting',
      'archive/2026/meeting',
    );
    expect(result.rewrites).toBe(1);
    expect(result.markdown).toContain('![[wiki-embed.png]]');
    expect(result.markdown).toContain('../../docs/md-image.png');
    expect(result.markdown).toContain('](./other.md)');
  });

  test('image refs in a doc whose target rename is unrelated stay untouched', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      'Image: ![alt](photo.png) and link [other](./other.md)\n',
      'docs/meeting.md',
      'docs/other.md',
      'docs/other-renamed.md',
    );
    expect(result.markdown).toContain('![alt](photo.png)');
    expect(result.markdown).toContain('[other](./other-renamed.md)');
  });

  test('same-dir source-doc rename (sibling rename) leaves bare-name image-refs alone', () => {
    const result = rewriteMarkdownLinksForDocumentRename(
      '![alt](photo.png)\n',
      'docs/meeting',
      'docs/meeting',
      'docs/meeting-v2',
    );
    expect(result).toEqual({
      markdown: '![alt](photo.png)\n',
      rewrites: 0,
    });
  });

  test('image refs are skipped inside fenced code blocks', () => {
    const md = ['```md', '![alt](photo.png)', '```', ''].join('\n');
    const result = rewriteMarkdownLinksForDocumentRename(
      md,
      'docs/meeting',
      'docs/meeting',
      'archive/meeting',
    );
    expect(result).toEqual({ markdown: md, rewrites: 0 });
  });
});

describe('rewriteJsxSrcRefsForDocumentRename', () => {
  test('rewrites Mirror src when value matches the rename source', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        'Before <Mirror src="api-spec" anchor="deprecation" /> after.\n',
        'index',
        'api-spec',
        'api-reference',
      ),
    ).toEqual({
      markdown: 'Before <Mirror src="api-reference" anchor="deprecation" /> after.\n',
      rewrites: 1,
    });
  });

  test('leaves Mirror src that points at a different doc untouched', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Mirror src="other-doc" anchor="foo" />\n',
        'index',
        'api-spec',
        'api-reference',
      ),
    ).toEqual({
      markdown: '<Mirror src="other-doc" anchor="foo" />\n',
      rewrites: 0,
    });
  });

  test('supports single-quoted attribute values', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        "<Mirror src='api-spec' anchor='deprecation' />\n",
        'index',
        'api-spec',
        'api-reference',
      ),
    ).toEqual({
      markdown: "<Mirror src='api-reference' anchor='deprecation' />\n",
      rewrites: 1,
    });
  });

  test('handles multiple Mirrors on the same line', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Mirror src="api-spec" anchor="a" /> and <Mirror src="api-spec" anchor="b" />\n',
        'index',
        'api-spec',
        'api-reference',
      ),
    ).toEqual({
      markdown:
        '<Mirror src="api-reference" anchor="a" /> and <Mirror src="api-reference" anchor="b" />\n',
      rewrites: 2,
    });
  });

  test('ignores Mirror tags inside fenced code blocks', () => {
    const md = ['```mdx', '<Mirror src="api-spec" anchor="x" />', '```', ''].join('\n');
    expect(rewriteJsxSrcRefsForDocumentRename(md, 'index', 'api-spec', 'api-reference')).toEqual({
      markdown: md,
      rewrites: 0,
    });
  });

  test('preserves prop order (anchor stays after src)', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Mirror anchor="x" src="old" />\n',
        'index',
        'old',
        'new',
      ),
    ).toEqual({
      markdown: '<Mirror anchor="x" src="new" />\n',
      rewrites: 1,
    });
  });

  test('returns rewrites=0 for docs with no Mirror tags', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename('Just prose, no JSX here.\n', 'index', 'old', 'new'),
    ).toEqual({
      markdown: 'Just prose, no JSX here.\n',
      rewrites: 0,
    });
  });

  test('skips Mirror tags inside inline code spans (e.g. docs explaining Mirror syntax)', () => {
    const input =
      'To embed the deprecation block, write `<Mirror src="api-spec" anchor="dep" />`.\n';
    expect(rewriteJsxSrcRefsForDocumentRename(input, 'index', 'api-spec', 'api-reference')).toEqual(
      {
        markdown: input,
        rewrites: 0,
      },
    );
  });

  test('ignores Mirror tags inside tilde fences', () => {
    const markdown = ['~~~md', '<Mirror src="old" anchor="x" />', '~~~', ''].join('\n');
    expect(rewriteJsxSrcRefsForDocumentRename(markdown, 'index', 'old', 'new')).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('rewrites Mirror outside inline code on the same line', () => {
    const input =
      'See `<Mirror src="api-spec" anchor="x" />` in docs. Live: <Mirror src="api-spec" anchor="y" />\n';
    const out =
      'See `<Mirror src="api-spec" anchor="x" />` in docs. Live: <Mirror src="api-reference" anchor="y" />\n';
    expect(rewriteJsxSrcRefsForDocumentRename(input, 'index', 'api-spec', 'api-reference')).toEqual(
      {
        markdown: out,
        rewrites: 1,
      },
    );
  });

  test('rewrites Excalidraw src preserving the leading slash', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        'Board: <Excalidraw src="/old/board.excalidraw" />\n',
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown: 'Board: <Excalidraw src="/new/board.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('rewrites a bare (no leading slash) Excalidraw src without adding one', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="old/board.excalidraw" />\n',
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="new/board.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('leaves an Excalidraw src that points at a different board untouched', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="/other/board.excalidraw" />\n',
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="/other/board.excalidraw" />\n',
      rewrites: 0,
    });
  });

  test('skips Excalidraw tags inside inline code spans', () => {
    const input = 'Write `<Excalidraw src="/old/board.excalidraw" />` to embed a board.\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        input,
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown: input,
      rewrites: 0,
    });
  });

  test('ignores Excalidraw tags inside fenced code blocks', () => {
    const markdown = ['```mdx', '<Excalidraw src="/old/board.excalidraw" />', '```', ''].join('\n');
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        markdown,
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('renaming a plain .md doc does not touch an Excalidraw src pointing elsewhere', () => {
    const markdown = 'See [[guides/setup]] and <Excalidraw src="/diagrams/arch.excalidraw" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        markdown,
        'docs/overview',
        'guides/setup',
        'guides/install',
      ),
    ).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('preserves title and other Excalidraw attrs byte-for-byte', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw title="Architecture  sketch" src=\'/old/board.excalidraw\' height="480" />\n',
        'index',
        'old/board.excalidraw',
        'new/board.excalidraw',
      ),
    ).toEqual({
      markdown:
        '<Excalidraw title="Architecture  sketch" src=\'/new/board.excalidraw\' height="480" />\n',
      rewrites: 1,
    });
  });

  test('rewrites Mirror and Excalidraw refs in one pass when both name the renamed doc', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Mirror src="old" anchor="x" /> and <Excalidraw src="/old" />\n',
        'index',
        'old',
        'new',
      ),
    ).toEqual({
      markdown: '<Mirror src="new" anchor="x" /> and <Excalidraw src="/new" />\n',
      rewrites: 2,
    });
  });

  test('matches a doc-relative Excalidraw src the way the renderer resolves it', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="board.excalidraw" />\n',
        'notes/index',
        'notes/board.excalidraw',
        'notes/sketch.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="sketch.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('a doc-relative src stays doc-relative when the board moves to a sibling folder', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="board.excalidraw" />\n',
        'notes/index',
        'notes/board.excalidraw',
        'archive/board.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="../archive/board.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('a ./-prefixed doc-relative src keeps its prefix on a same-folder rename', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="./board.excalidraw" />\n',
        'notes/index',
        'notes/board.excalidraw',
        'notes/sketch.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="./sketch.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('a doc-relative-looking src that resolves elsewhere does not match the rename', () => {
    const markdown = '<Excalidraw src="diagrams/board.excalidraw" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        markdown,
        'notes/index',
        'diagrams/board.excalidraw',
        'archive/board.excalidraw',
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('root-relative spelling is preserved on a doc-relative-capable tag', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="/notes/board.excalidraw" />\n',
        'notes/index',
        'notes/board.excalidraw',
        'archive/board.excalidraw',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="/archive/board.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('containing-doc move recomputes a doc-relative src for the new location', () => {
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        '<Excalidraw src="board.excalidraw" />\n',
        'notes/index',
        'notes/index',
        'archive/index',
      ),
    ).toEqual({
      markdown: '<Excalidraw src="../notes/board.excalidraw" />\n',
      rewrites: 1,
    });
  });

  test('containing-doc same-folder rename leaves a doc-relative src untouched', () => {
    const markdown = '<Excalidraw src="board.excalidraw" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(markdown, 'notes/index', 'notes/index', 'notes/overview'),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('containing-doc move leaves root-relative and bare-doc-name srcs untouched', () => {
    const markdown =
      '<Excalidraw src="/notes/board.excalidraw" /> and <Mirror src="api-spec" anchor="x" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(markdown, 'notes/index', 'notes/index', 'archive/index'),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('refuses a quote-bearing newDocumentPath on the bare-doc-name branch', () => {
    const markdown = '<Mirror src="api-spec" anchor="x" />\n';
    expect(rewriteJsxSrcRefsForDocumentRename(markdown, 'index', 'api-spec', 'api"spec')).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('refuses a >-bearing newDocumentPath on the bare-doc-name branch', () => {
    const markdown = '<Mirror src="api-spec" anchor="x" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(markdown, 'index', 'api-spec', 'notes > archive'),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('refuses a quote-bearing newDocumentPath on the doc-relative branch', () => {
    const markdown = '<Excalidraw src="board.excalidraw" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        markdown,
        'notes/index',
        'notes/board.excalidraw',
        'notes/bo"ard.excalidraw',
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('refuses a >-bearing newDocumentPath on the doc-relative branch', () => {
    const markdown = '<Excalidraw src="/notes/board.excalidraw" />\n';
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        markdown,
        'index',
        'notes/board.excalidraw',
        'notes > archive.excalidraw',
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('data-src is not read as src (whitespace-anchored attribute matcher)', () => {
    const markdown = '<Mirror data-src="old" anchor="x" src="other" />\n';
    expect(rewriteJsxSrcRefsForDocumentRename(markdown, 'index', 'old', 'new')).toEqual({
      markdown,
      rewrites: 0,
    });
  });
});

describe('rewriteAssetReferencesForRename', () => {
  test('rewrites markdown images, markdown links, and wiki embeds that point at the moved asset', () => {
    const result = rewriteAssetReferencesForRename(
      [
        '![Diagram](./media/diagram.png)',
        '[Download](./media/diagram.png?dl=1#page)',
        '![[docs/media/diagram.png|Diagram]]',
        '[[docs/media/diagram.png#page=2|PDF-ish]]',
        '',
      ].join('\n'),
      'docs/guide',
      'docs/media/diagram.png',
      'docs/assets/hero.png',
      ['docs/media/diagram.png'],
    );

    expect(result).toEqual({
      markdown: [
        '![Diagram](./assets/hero.png)',
        '[Download](./assets/hero.png?dl=1#page)',
        '![[docs/assets/hero.png|Diagram]]',
        '[[docs/assets/hero.png#page=2|PDF-ish]]',
        '',
      ].join('\n'),
      rewrites: 4,
    });
  });

  test('preserves root-absolute asset href shape', () => {
    const result = rewriteAssetReferencesForRename(
      '![Root](/docs/media/root.png)\n',
      'docs/guide',
      'docs/media/root.png',
      'assets/root.png',
      ['docs/media/root.png'],
    );

    expect(result).toEqual({
      markdown: '![Root](/assets/root.png)\n',
      rewrites: 1,
    });
  });

  test('preserves percent encoding for rewritten markdown asset hrefs', () => {
    const result = rewriteAssetReferencesForRename(
      '![Spaced](./media/asset%20with%20spaces.png?dl=1#hero)\n',
      'docs/guide',
      'docs/media/asset with spaces.png',
      'docs/final/asset with spaces (2).png',
      ['docs/media/asset with spaces.png'],
    );

    expect(result).toEqual({
      markdown: '![Spaced](./final/asset%20with%20spaces%20%282%29.png?dl=1#hero)\n',
      rewrites: 1,
    });
  });

  test('matches a %2520 href to a literal %20-bearing asset filename without double decoding', () => {
    const result = rewriteAssetReferencesForRename(
      '![Literal](./media/name%2520with%2520percents.png)\n',
      'docs/guide',
      'docs/media/name%20with%20percents.png',
      'docs/final/name%20with%20percents.png',
      ['docs/media/name%20with%20percents.png'],
    );

    expect(result).toEqual({
      markdown: '![Literal](./final/name%2520with%2520percents.png)\n',
      rewrites: 1,
    });
  });

  test('preserves literal spaces for rewritten wiki asset hrefs', () => {
    const result = rewriteAssetReferencesForRename(
      '![[docs/media/asset with spaces.png|Spaced]]\n',
      'docs/guide',
      'docs/media/asset with spaces.png',
      'docs/final/asset with spaces (2).png',
      ['docs/media/asset with spaces.png'],
    );

    expect(result).toEqual({
      markdown: '![[docs/final/asset with spaces (2).png|Spaced]]\n',
      rewrites: 1,
    });
  });

  test('a wiki asset target matches on its literal percent sequences', () => {
    const result = rewriteAssetReferencesForRename(
      '![[docs/media/100%20done.png|Progress]]\n',
      'docs/guide',
      'docs/media/100%20done.png',
      'docs/final/100%20done.png',
      ['docs/media/100%20done.png'],
    );

    expect(result).toEqual({
      markdown: '![[docs/final/100%20done.png|Progress]]\n',
      rewrites: 1,
    });
  });

  test('a wiki asset target does not match the decoded neighbour asset', () => {
    const result = rewriteAssetReferencesForRename(
      '![[docs/media/100%20done.png|Progress]]\n',
      'docs/guide',
      'docs/media/100 done.png',
      'docs/final/100 done.png',
      ['docs/media/100 done.png'],
    );

    expect(result).toEqual({
      markdown: '![[docs/media/100%20done.png|Progress]]\n',
      rewrites: 0,
    });
  });

  test('a markdown asset href still matches the decoded asset path', () => {
    const result = rewriteAssetReferencesForRename(
      '![Progress](./media/100%20done.png)\n',
      'docs/guide',
      'docs/media/100 done.png',
      'docs/final/100 done.png',
      ['docs/media/100 done.png'],
    );

    expect(result).toEqual({
      markdown: '![Progress](./final/100%20done.png)\n',
      rewrites: 1,
    });
  });

  test('rewrites HTML src and href attributes that point at the moved asset', () => {
    const result = rewriteAssetReferencesForRename(
      [
        '<img alt="diagram" src="./media/diagram.png">',
        "<a href='./media/diagram.png?dl=1'>download</a>",
        '<!-- <img src="./media/diagram.png"> -->',
        '',
      ].join('\n'),
      'docs/guide',
      'docs/media/diagram.png',
      'docs/assets/hero.png',
      ['docs/media/diagram.png'],
    );

    expect(result).toEqual({
      markdown: [
        '<img alt="diagram" src="./assets/hero.png">',
        "<a href='./assets/hero.png?dl=1'>download</a>",
        '<!-- <img src="./media/diagram.png"> -->',
        '',
      ].join('\n'),
      rewrites: 2,
    });
  });

  test.for([
    [
      'an attribute before src holds a closing bracket',
      '<img alt="a > b" src="./media/diagram.png" />',
      '<img alt="a > b" src="./assets/hero.png" />',
    ],
    [
      'the element is a video poster',
      '<video src="./media/clip.mp4" poster="./media/diagram.png" controls />',
      '<video src="./media/clip.mp4" poster="./assets/hero.png" controls />',
    ],
    [
      'the src is curly-quoted',
      '<img src=“./media/diagram.png” />',
      '<img src=“./assets/hero.png” />',
    ],
    ['the src is unquoted', '<img src=./media/diagram.png />', '<img src=./assets/hero.png />'],
  ])('rewrites the moved asset when %s', ([, before, after]) => {
    expect(
      rewriteAssetReferencesForRename(
        `${before}\n`,
        'docs/guide',
        'docs/media/diagram.png',
        'docs/assets/hero.png',
        ['docs/media/diagram.png'],
      ),
    ).toEqual({ markdown: `${after}\n`, rewrites: 1 });
  });

  test('rewrites an HTML src padded with spaces, which a browser loads without them', () => {
    expect(
      rewriteAssetReferencesForRename(
        '<img src=" ./media/diagram.png "> and <a href="./media/diagram.png ">get</a>\n',
        'docs/guide',
        'docs/media/diagram.png',
        'docs/assets/hero.png',
      ),
    ).toEqual({
      markdown: '<img src="./assets/hero.png"> and <a href="./assets/hero.png">get</a>\n',
      rewrites: 2,
    });
  });

  test('leaves an asset link after an unclosed html comment untouched', () => {
    const markdown = '<!-- ![Old](./media/diagram.png)\n';
    expect(
      rewriteAssetReferencesForRename(
        markdown,
        'docs/guide',
        'docs/media/diagram.png',
        'docs/assets/hero.png',
        ['docs/media/diagram.png'],
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('skips remote URLs, fenced code, and inline code', () => {
    const markdown = [
      '![Remote](https://example.com/media/diagram.png)',
      '`![Inline](./media/diagram.png)`',
      '```md',
      '![Code](./media/diagram.png)',
      '```',
      '',
    ].join('\n');

    expect(
      rewriteAssetReferencesForRename(
        markdown,
        'docs/guide',
        'docs/media/diagram.png',
        'docs/assets/hero.png',
        ['docs/media/diagram.png'],
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('a destination with backslash escapes names the stored file a parsed page reads it as, in raw and angle form', () => {
    expect(
      rewriteAssetReferencesForRename(
        `${String.raw`![a](a\\.png) [a](<a\\.png>)`}\n`,
        'notes',
        String.raw`a\.png`,
        'b.png',
      ),
    ).toEqual({ markdown: '![a](b.png) [a](<b.png>)\n', rewrites: 2 });
    expect(
      rewriteAssetReferencesForRename(
        `${String.raw`![s](shot\\)`}\n`,
        'notes',
        'shot\\',
        'shot.png',
      ),
    ).toEqual({ markdown: '![s](shot.png)\n', rewrites: 1 });
    expect(
      rewriteAssetReferencesForRename(`${String.raw`![a](a\.png)`}\n`, 'notes', 'a.png', 'b.png'),
    ).toEqual({ markdown: '![a](b.png)\n', rewrites: 1 });
  });

  test('moving a file whose name holds a backslash writes the backslash itself, so the rewritten reference still names it', () => {
    expect(
      rewriteAssetReferencesForRename(
        `${String.raw`![a](a\\.png) <img src="a\.png">`}\n`,
        'notes',
        String.raw`a\.png`,
        String.raw`media/a\.png`,
      ),
    ).toEqual({
      markdown: `${String.raw`![a](media/a\\.png) <img src="media/a\.png">`}\n`,
      rewrites: 2,
    });
  });

  test('leaves text after an element whose attribute holds a bracket untouched', () => {
    const markdown = '<a title="<c"> src="./media/diagram.png" x" />\n';
    expect(
      rewriteAssetReferencesForRename(
        markdown,
        'docs/guide',
        'docs/media/diagram.png',
        'docs/assets/hero.png',
        ['docs/media/diagram.png'],
      ),
    ).toEqual({ markdown, rewrites: 0 });
  });
});

describe('rewriteAssetCoverForRename', () => {
  test('rewrites a root-anchored cover naming the old asset path', () => {
    expect(
      rewriteAssetCoverForRename(
        '---\ntitle: Trip\ncover: /assets/image.png\n---\n# Trip\n',
        'assets/image.png',
        'assets/pasted-20261005-123456.png',
      ),
    ).toEqual({
      markdown: '---\ntitle: Trip\ncover: /assets/pasted-20261005-123456.png\n---\n# Trip\n',
      rewrites: 1,
    });
  });

  test.for([
    ['double-quoted', 'cover: "/assets/image.png"', 'cover: "/assets/final.png"'],
    ['single-quoted', "cover: '/assets/image.png'", "cover: '/assets/final.png'"],
    ['relative', 'cover: assets/image.png', 'cover: assets/final.png'],
    ['dot-relative', "cover: './assets/image.png'", "cover: './assets/final.png'"],
    ['banner key', 'banner: /assets/image.png', 'banner: /assets/final.png'],
    ['wiki form', 'cover: "[[assets/image.png]]"', 'cover: "[[assets/final.png]]"'],
    ['spaced wiki form', 'cover: "[[ assets/image.png ]]"', 'cover: "[[ assets/final.png ]]"'],
    [
      'wiki form with an alias',
      "cover: '[[assets/image.png|Hero]]'",
      "cover: '[[assets/final.png|Hero]]'",
    ],
    ['anchored', 'cover: &hero /assets/image.png', 'cover: &hero /assets/final.png'],
    ['trailing comment', 'cover: /assets/image.png   # hero', 'cover: /assets/final.png   # hero'],
    ['inner spaces kept', 'cover: " /assets/image.png "', 'cover: " /assets/final.png "'],
  ])('rewrites a %s cover and nothing else', ([, before, after]) => {
    const page = (line: string) =>
      `---\r\ntitle:   "Trip"   # spaced\r\n${line}\r\ncover_y: 0.4\r\ntags: [a,  b]\r\n---\r\nBody\r\n`;
    expect(
      rewriteAssetCoverForRename(page(before), 'assets/image.png', 'assets/final.png'),
    ).toEqual({ markdown: page(after), rewrites: 1 });
  });

  test('a relative cover names a path from the project root, not from the page folder', () => {
    const markdown = '---\ncover: image.png\n---\n';
    expect(rewriteAssetCoverForRename(markdown, 'notes/image.png', 'notes/final.png')).toEqual({
      markdown,
      rewrites: 0,
    });
    expect(rewriteAssetCoverForRename(markdown, 'image.png', 'final.png')).toEqual({
      markdown: '---\ncover: final.png\n---\n',
      rewrites: 1,
    });
  });

  test.for([
    ['a longer name', 'assets/image.png', 'cover: /assets/image.png.bak'],
    ['a different folder', 'assets/image.png', 'cover: /other/assets/image.png'],
    ['a shorter name', 'assets/image.png', 'cover: /assets/mage.png'],
    ['a key that is not a cover', 'assets/image.png', 'thumbnail: /assets/image.png'],
    ['a nested cover key', 'assets/image.png', 'page:\n  cover: /assets/image.png'],
    ['a block scalar', 'assets/image.png', 'cover: |\n  /assets/image.png'],
    [
      'a dot-dot segment the page header refuses',
      'assets/image.png',
      'cover: notes/../assets/image.png',
    ],
    ['a scheme the page header reads as a URL', 'c:image.png', 'cover: c:image.png'],
    ['a query the page header refuses', 'assets/a?b.png', 'cover: /assets/a?b.png'],
    ['a fragment the page header refuses', 'assets/a#b.png', 'cover: /assets/a#b.png'],
  ])('leaves %s untouched', ([, oldPath, line]) => {
    const markdown = `---\n${line}\n---\n# Page\n`;
    expect(rewriteAssetCoverForRename(markdown, oldPath, 'assets/final.png')).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('frontmatter without a cover and a page without frontmatter come back byte for byte', () => {
    for (const markdown of [
      '---\n# owner note\ntitle:  Trip \ntags:\n  - travel\n---\n![](/assets/image.png)\n',
      '![](/assets/image.png)\ncover: /assets/image.png\n',
      '---\ncover: [unclosed\n---\n',
    ]) {
      expect(rewriteAssetCoverForRename(markdown, 'assets/image.png', 'assets/final.png')).toEqual({
        markdown,
        rewrites: 0,
      });
    }
  });

  test('quotes a plain cover when the new path would not survive unquoted', () => {
    expect(
      rewriteAssetCoverForRename(
        '---\ncover: /assets/image.png # hero\n---\n',
        'assets/image.png',
        'assets/trip: day 2.png',
      ),
    ).toEqual({ markdown: '---\ncover: "/assets/trip: day 2.png" # hero\n---\n', rewrites: 1 });
  });

  test('rewrites every cover key that names the old path', () => {
    expect(
      rewriteAssetCoverForRename(
        '---\nbanner: /assets/image.png\ncover: assets/image.png\n---\n',
        'assets/image.png',
        'assets/a-longer-final-name.png',
      ),
    ).toEqual({
      markdown:
        '---\nbanner: /assets/a-longer-final-name.png\ncover: assets/a-longer-final-name.png\n---\n',
      rewrites: 2,
    });
  });
});

describe('rewriteAssetReferencesForMoves', () => {
  const cases: readonly {
    readonly name: string;
    readonly markdown: string;
    readonly source: { readonly from: string; readonly to: string };
    readonly moves: Readonly<Record<string, string>>;
    readonly expected: string;
    readonly rewrites: number;
    readonly linked: readonly string[];
  }[] = [
    {
      name: 'a page that stays put rewrites exactly like the single-name rename',
      markdown: '![Logo](../img/logo.png) and ![Root](/img/logo.png)\n',
      source: { from: 'notes/a', to: 'notes/a' },
      moves: { 'img/logo.png': 'brand/logo.png' },
      expected: '![Logo](../brand/logo.png) and ![Root](/brand/logo.png)\n',
      rewrites: 2,
      linked: ['img/logo.png'],
    },
    {
      name: 'a moved page resolves against its old name and rebuilds against its new name',
      markdown: '![Logo](../img/logo.png)\n',
      source: { from: 'notes/deep/a', to: 'a' },
      moves: { 'notes/img/logo.png': 'brand/logo.png' },
      expected: '![Logo](brand/logo.png)\n',
      rewrites: 1,
      linked: ['notes/img/logo.png'],
    },
    {
      name: 'a moved page keeps a root-absolute href root-absolute',
      markdown: '![Root](/img/logo.png)\n',
      source: { from: 'notes/a', to: 'docs/deeper/a' },
      moves: { 'img/logo.png': 'brand/logo.png' },
      expected: '![Root](/brand/logo.png)\n',
      rewrites: 1,
      linked: ['img/logo.png'],
    },
    {
      name: 'a moved page leaves links to assets that did not move untouched',
      markdown: '![Other](./other.png)\n',
      source: { from: 'notes/a', to: 'docs/a' },
      moves: { 'img/logo.png': 'brand/logo.png' },
      expected: '![Other](./other.png)\n',
      rewrites: 0,
      linked: [],
    },
    {
      name: 'swapped assets are each rewritten once, never chained through the other move',
      markdown: '![A](./a.png) ![B](./b.png)\n',
      source: { from: 'img/page', to: 'img/page' },
      moves: { 'img/a.png': 'img/b.png', 'img/b.png': 'img/a.png' },
      expected: '![A](./b.png) ![B](./a.png)\n',
      rewrites: 2,
      linked: ['img/a.png', 'img/b.png'],
    },
    {
      name: 'wiki embeds and HTML attributes follow the two names too',
      markdown: '![[img/my logo.png|Logo]]\n<img src="../img/my%20logo.png">\n',
      source: { from: 'notes/a', to: 'docs/sub/a' },
      moves: { 'img/my logo.png': 'brand/my logo.png' },
      expected: '![[brand/my logo.png|Logo]]\n<img src="../../brand/my%20logo.png">\n',
      rewrites: 2,
      linked: ['img/my logo.png'],
    },
  ];

  for (const row of cases) {
    test(row.name, () => {
      const result = rewriteAssetReferencesForMoves(
        row.markdown,
        row.source,
        createAssetMoveRewriteContext(new Map(Object.entries(row.moves)), [
          ...new Map(Object.entries(row.moves)).keys(),
        ]),
      );
      expect(result.markdown).toBe(row.expected);
      expect(result.rewrites).toBe(row.rewrites);
      expect([...result.rewrittenAssets].sort()).toEqual(row.linked);
    });
  }

  test('every rewritten href resolves from the new page name to the moved asset', () => {
    const { markdown } = rewriteAssetReferencesForMoves(
      '![Logo](./img/logo.png)\n',
      { from: 'notes/a', to: 'archive/2026/a' },
      createAssetMoveRewriteContext(new Map([['notes/img/logo.png', 'brand/logo.png']]), [
        ...new Map([['notes/img/logo.png', 'brand/logo.png']]).keys(),
      ]),
    );
    const href = markdown.match(/\]\((.*)\)/)?.[1] ?? '';
    expect(resolveAssetBrainPath(href, 'archive/2026/a', { literal: false })).toBe(
      'brand/logo.png',
    );
  });
});

describe('rewriteAssetCoverForMoves', () => {
  test('swapped covers are each rewritten once and name the asset they linked', () => {
    const result = rewriteAssetCoverForMoves(
      '---\ncover: /img/a.png\nbanner: "[[img/b.png]]"\n---\n# Page\n',
      new Map([
        ['img/a.png', 'img/b.png'],
        ['img/b.png', 'img/a.png'],
      ]),
    );

    expect(result.markdown).toBe('---\ncover: /img/b.png\nbanner: "[[img/a.png]]"\n---\n# Page\n');
    expect(result.rewrites).toBe(2);
    expect([...result.rewrittenAssets].sort()).toEqual(['img/a.png', 'img/b.png']);
  });

  test('a cover naming an asset that did not move is left alone', () => {
    const markdown = '---\ncover: /img/other.png\n---\n![Logo](/img/a.png)\n';
    const result = rewriteAssetCoverForMoves(markdown, new Map([['img/a.png', 'brand/a.png']]));

    expect(result).toEqual({ markdown, rewrites: 0, rewrittenAssets: new Set() });
  });

  test('rewrites the cover of a page whose frontmatter follows a byte-order mark and keeps the mark', () => {
    const result = rewriteAssetCoverForMoves(
      '\uFEFF---\ncover: /img/a.png\n---\n# Page\n',
      new Map([['img/a.png', 'brand/a.png']]),
    );

    expect(result.markdown).toBe('\uFEFF---\ncover: /brand/a.png\n---\n# Page\n');
    expect(result.rewrites).toBe(1);
  });
});

describe('rewritten hrefs round-trip back through the canonical resolvers', () => {
  const awkward = [
    'Agent Memory',
    'team plan (draft) #1',
    'R&D notes',
    "don't panic!",
    'café résumé',
  ];

  for (const name of awkward) {
    test(`document rename to ${JSON.stringify(name)} emits a resolvable href`, () => {
      const { markdown, rewrites } = rewriteMarkdownLinksForDocumentRename(
        '[Link](./Old%20Name.md)\n',
        'blogs/drafts/index.md',
        'blogs/drafts/Old Name.md',
        `blogs/drafts/${name}.md`,
      );

      expect(rewrites).toBe(1);
      const href = markdown.match(/\]\((.*)\)/)?.[1] ?? '';
      expect(href).not.toMatch(/[ ()#?]/);
      expect(resolveInternalHrefPath(href, 'blogs/drafts/index.md')?.documentPath).toBe(
        `blogs/drafts/${name}.md`,
      );
    });

    test(`asset rename to ${JSON.stringify(name)} emits a resolvable href`, () => {
      const { markdown, rewrites } = rewriteAssetReferencesForRename(
        '![Img](./media/old%20name.png)\n',
        'docs/guide',
        'docs/media/old name.png',
        `docs/final/${name}.png`,
        ['docs/media/old name.png'],
      );

      expect(rewrites).toBe(1);
      const href = markdown.match(/\]\((.*)\)/)?.[1] ?? '';
      expect(href).not.toMatch(/[ ()#?]/);
      expect(resolveAssetBrainPath(href, 'docs/guide', { literal: false })).toBe(
        `docs/final/${name}.png`,
      );
    });
  }

  test('a source move re-encodes outbound links to space-bearing targets', () => {
    const { markdown, rewrites } = rewriteOutboundMarkdownLinksForSourceMove(
      '[Agent Memory](./Agent%20Memory.md)\n',
      'blogs/drafts/index.md',
      'blogs/index.md',
    );

    expect(rewrites).toBe(1);
    expect(markdown).toBe('[Agent Memory](./drafts/Agent%20Memory.md)\n');
    expect(
      resolveInternalHrefPath('./drafts/Agent%20Memory.md', 'blogs/index.md')?.documentPath,
    ).toBe('blogs/drafts/Agent Memory.md');
  });

  test('an asset name containing # is escaped, not left to truncate the href', () => {
    const { markdown } = rewriteAssetReferencesForRename(
      '![Hash](./media/my%23file.png)\n',
      'docs/guide',
      'docs/media/my#file.png',
      'docs/final/my#file.png',
      ['docs/media/my#file.png'],
    );

    expect(markdown).toBe('![Hash](./final/my%23file.png)\n');
    expect(resolveAssetBrainPath('./final/my%23file.png', 'docs/guide', { literal: false })).toBe(
      'docs/final/my#file.png',
    );
  });
});

describe('rewriteWikiLinksForDocumentRename — escaped alias separators inside GFM tables', () => {
  const mdManager = new MarkdownManager({ extensions: sharedExtensions });

  function dataRowCellCount(markdown: string): number {
    let count = -1;
    const walk = (node: PmJson): void => {
      if (
        node.type === 'tableRow' &&
        (node.content ?? []).some((child) => child.type === 'tableCell')
      ) {
        count = (node.content ?? []).length;
      }
      for (const child of node.content ?? []) walk(child);
    };
    walk(mdManager.parse(markdown) as unknown as PmJson);
    return count;
  }

  test.each([
    ['| Link |\n| --- |\n| [[beta]] |', '| Link |\n| --- |\n| [[gamma\\|beta]] |'],
    [
      'Link | Note\n--- | ---\n[[beta#part]] | value',
      'Link | Note\n--- | ---\n[[gamma#part\\|beta#part]] | value',
    ],
  ])('synthesized alias keeps the table row intact', (before, after) => {
    const context = createWikiRenameContext(['beta'], new Map([['beta', 'gamma']]));
    const result = rewriteWikiLinksForRenameMap(before, 'index', context);
    expect(result).toEqual({ markdown: after, rewrites: 1 });
    expect(dataRowCellCount(result.markdown)).toBe(dataRowCellCount(before));
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'gamma',
      alias: before.includes('#part') ? 'beta#part' : 'beta',
    });
  });

  test.each([
    ['| A | B |\n|-|-|\n| [[beta]] | c |', '| A | B |\n|-|-|\n| [[gamma\\|beta]] | c |'],
    ['| A | B |\n|--|--|\n| [[beta]] | c |', '| A | B |\n|--|--|\n| [[gamma\\|beta]] | c |'],
    ['| A | B |\n|:-:|:-:|\n| [[beta]] | c |', '| A | B |\n|:-:|:-:|\n| [[gamma\\|beta]] | c |'],
    [
      '> | A | B |\n> |---|---|\n> | [[beta]] | c |',
      '> | A | B |\n> |---|---|\n> | [[gamma\\|beta]] | c |',
    ],
    [
      '- | A | B |\n  | --- | --- |\n  | [[beta]] | c |',
      '- | A | B |\n  | --- | --- |\n  | [[gamma\\|beta]] | c |',
    ],
    ['| A |\n| --- |\n| x |\n[[beta]]', '| A |\n| --- |\n| x |\n[[gamma\\|beta]]'],
  ])('synthesized alias keeps every GFM table form intact: %j', (before, after) => {
    const context = createWikiRenameContext(['beta'], new Map([['beta', 'gamma']]));
    const result = rewriteWikiLinksForRenameMap(before, 'index', context);
    expect(result).toEqual({ markdown: after, rewrites: 1 });
    expect(dataRowCellCount(result.markdown)).toBe(dataRowCellCount(before));
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'gamma',
      alias: 'beta',
    });
  });

  test.each([
    [
      '| A |\n| --- |\n| x |\n# Heading [[beta]]',
      '| A |\n| --- |\n| x |\n# Heading [[gamma|beta]]',
    ],
    ['```\n| A |\n| --- |\n```\n[[beta]]', '```\n| A |\n| --- |\n```\n[[gamma|beta]]'],
  ])('synthesized alias outside a GFM table stays unescaped: %j', (before, after) => {
    const context = createWikiRenameContext(['beta'], new Map([['beta', 'gamma']]));
    expect(rewriteWikiLinksForRenameMap(before, 'index', context)).toEqual({
      markdown: after,
      rewrites: 1,
    });
  });

  test.each([
    [
      '| A | B |\n|---|---|\n| <Foo src=“/x.png” /> | [[beta]] |',
      '| A | B |\n|---|---|\n| <Foo src=“/x.png” /> | [[gamma\\|beta]] |',
    ],
    [
      '<Foo src=“/x.png” />\n\n[[beta]] and a | pipe',
      '<Foo src=“/x.png” />\n\n[[gamma\\|beta]] and a | pipe',
    ],
    ['<Foo src=“/x.png” /> |\n\n[[beta]]', '<Foo src=“/x.png” /> |\n\n[[gamma|beta]]'],
  ])(
    'a page the markdown parser rejects escapes the synthesized alias on every line with a pipe: %j',
    (before, after) => {
      const context = createWikiRenameContext(['beta'], new Map([['beta', 'gamma']]));
      const result = rewriteWikiLinksForRenameMap(before, 'index', context);
      expect(result).toEqual({ markdown: after, rewrites: 1 });
      const link = /\[\[[^\]]*\]\]/.exec(result.markdown)?.[0] ?? '';
      expect(parseWikiLink(link)).toMatchObject({ target: 'gamma', alias: 'beta' });
    },
  );

  test('no-anchor rename keeps the escape and the cell whole', () => {
    const row = '| Link |\n| --- |\n| [[Page\\|Friendly label]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage\\|Friendly label]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      alias: 'Friendly label',
    });
  });

  test('anchor rename keeps the escape and the cell whole', () => {
    const row = '| Link |\n| --- |\n| [[Page#sec\\|Alias]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage#sec\\|Alias]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      anchor: 'sec',
      alias: 'Alias',
    });
  });

  test('empty-anchor rename keeps the authored separator replay', () => {
    const row = '| Link |\n| --- |\n| [[Page#\\|Alias]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage#\\|Alias]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      anchor: null,
      alias: 'Alias',
    });
  });

  test('folded-pipe alias rename keeps every escape and the cell whole', () => {
    const row = '| Link |\n| --- |\n| [[a\\|b\\|c]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'a', 'NewA');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewA\\|b\\|c]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewA',
      alias: 'b|c',
    });
  });

  test('escape-then-whitespace target rename keeps the escape and the cell whole', () => {
    const row = '| Link |\n| --- |\n| [[Page\\ |Alias]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage\\|Alias]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      alias: 'Alias',
    });
  });

  test('whitespace-only anchor rename matches the serializer canonical form', () => {
    const result = rewriteWikiLinksForDocumentRename(
      'See [[Page# |Alias]] here.\n',
      'Page',
      'NewPage',
    );
    expect(result).toEqual({
      markdown: 'See [[NewPage|Alias]] here.\n',
      rewrites: 1,
    });
    expect(mdManager.serialize(mdManager.parse(result.markdown)).trim()).toBe(
      result.markdown.trim(),
    );
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      anchor: null,
      alias: 'Alias',
    });
  });

  test('whitespace-only alias rename is a serializer fixed point', () => {
    const row = '| Link |\n| --- |\n| [[Page\\| ]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage\\| ]] |',
      rewrites: 1,
    });
    expect(mdManager.serialize(mdManager.parse(result.markdown)).trim()).toBe(result.markdown);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      alias: null,
    });
  });

  test('whitespace-only alias behind an anchor rename is a serializer fixed point', () => {
    const row = '| L |\n| --- |\n| [[Page#sec\\| ]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| L |\n| --- |\n| [[NewPage#sec\\| ]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(mdManager.serialize(mdManager.parse(result.markdown)).trim()).toBe(result.markdown);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      anchor: 'sec',
      alias: null,
    });
  });

  test('escaped-target rename with a whitespace anchor repairs the table cell', () => {
    const row = '| Link |\n| --- |\n| [[Page\\# |Alias]] |';
    const result = rewriteWikiLinksForDocumentRename(row, 'Page', 'NewPage');
    expect(result).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage\\|Alias]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
    expect(mdManager.serialize(mdManager.parse(result.markdown)).trim()).toBe(result.markdown);
    expect(findWikiLinkAttrs(mdManager.parse(result.markdown) as unknown as PmJson)).toMatchObject({
      target: 'NewPage',
      anchor: null,
      alias: 'Alias',
    });
  });

  test('an unescaped separator stays unescaped on rename', () => {
    expect(
      rewriteWikiLinksForDocumentRename('| Link |\n| --- |\n| [[Page|Alias]] |', 'Page', 'NewPage'),
    ).toEqual({
      markdown: '| Link |\n| --- |\n| [[NewPage|Alias]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount('| Link |\n| --- |\n| [[NewPage|Alias]] |')).toBe(2);
  });

  test('embed asset rename inside a table keeps the escape and the cell whole', () => {
    const row = '| pic |\n| --- |\n| ![[Attach/pic.png\\|alt]] |';
    const result = rewriteAssetReferencesForRename(
      row,
      'doc.md',
      'Attach/pic.png',
      'Attach/new.png',
      ['Attach/pic.png'],
    );
    expect(result).toEqual({
      markdown: '| pic |\n| --- |\n| ![[Attach/new.png\\|alt]] |',
      rewrites: 1,
    });
    expect(dataRowCellCount(result.markdown)).toBe(1);
  });
});

describe('removeAssetReferences', () => {
  test.for([
    ['a markdown image', '![shot](/notes/shot.png "hero")'],
    ['a relative markdown image', '![](shot.png)'],
    ['an angle-bracketed image', '![](</notes/shot.png>)'],
    ['a markdown link', '[shot.png](shot.png)'],
    ['a wiki embed', '![[shot.png]]'],
    ['a wiki embed with an alias', '![[shot.png|Hero]]'],
  ])('removes %s on a line of its own, with its line', ([, construct]) => {
    expect(
      removeAssetReferences(`# Page\n\n${construct}\n\nAfter\n`, 'notes/page', ['notes/shot.png']),
    ).toEqual({ markdown: '# Page\n\n\nAfter\n', rewrites: 1 });
  });

  test('removes an inline construct and leaves the rest of its line byte for byte', () => {
    expect(
      removeAssetReferences('See  ![a](./shot.png)  here, [doc](/x.pdf).\r\n', 'notes/page', [
        'notes/shot.png',
      ]),
    ).toEqual({ markdown: 'See    here, [doc](/x.pdf).\r\n', rewrites: 1 });
  });

  test.for([
    ['an image element', '<img src="/notes/shot.png" />'],
    ['a sized image element', '<img src="/notes/shot.png" width={320} alt="Hero" />'],
    ['an unclosed html image', "<img src='shot.png'>"],
    ['a self-closed video element', "<video src='/notes/shot.png' controls />"],
    ['a media source', '<source src="/notes/shot.png" type="image/png">'],
    ['an image whose alt holds a closing bracket', '<img alt="a > b" src="/notes/shot.png" />'],
    [
      'an image whose title holds a self-closing slash',
      '<img src="/notes/shot.png" title="a/>b" />',
    ],
    [
      'an image whose width is an expression',
      '<img src="/notes/shot.png" width={1 > 0 ? 320 : 0} />',
    ],
    ['an image whose source is curly-quoted', '<img src=“/notes/shot.png” alt=“Hero” />'],
    [
      'an image whose handler nests an object before an arrow',
      '<img src="/notes/shot.png" onError={report({ retry: 1 }, (e) => e)} />',
    ],
    [
      'a video whose poster is another file',
      '<video src="/notes/shot.png" poster="/notes/thumb.png" controls />',
    ],
  ])('removes %s on a line of its own, with its line', ([, element]) => {
    expect(
      removeAssetReferences(`# Page\n\n${element}\n\nAfter\n`, 'notes/page', ['notes/shot.png']),
    ).toEqual({ markdown: '# Page\n\n\nAfter\n', rewrites: 1 });
  });

  test('removes an inline image element and leaves the rest of its line byte for byte', () => {
    expect(
      removeAssetReferences(
        'See <img src="/notes/shot.png" width={320} /> and <a href="/notes/keep.pdf"><img src="shot.png" /></a>.\r\n',
        'notes/page',
        ['notes/shot.png'],
      ),
    ).toEqual({ markdown: 'See  and <a href="/notes/keep.pdf"></a>.\r\n', rewrites: 2 });
  });

  test.for([
    [
      'a stray bracket before the element',
      'Keep a<b then <img src="/notes/shot.png" /> after\n',
      'Keep a<b then  after\n',
    ],
    [
      'a span that is not one element',
      'Keep <b then, src="/notes/shot.png" /> after\n',
      'Keep <b then, src="" /> after\n',
    ],
    [
      'an element whose expression ends at its first closing brace',
      'Before <img src="/notes/shot.png" alt={"} /> keep me {"} /> after\n',
      'Before  keep me {"} /> after\n',
    ],
    [
      'an element whose expression is a template holding a brace',
      '<img src="/notes/shot.png" alt={`a}b`} />\n',
      '<img src="" alt={`a}b`} />\n',
    ],
    [
      'an element whose curly-quoted value holds its closing bracket',
      'Before <img src="/notes/shot.png" alt=“ /> keep me ” /> after\n',
      'Before <img src="" alt=“ /> keep me ” /> after\n',
    ],
    [
      'an image whose curly-quoted value holds a closing bracket',
      '<img src=“/notes/shot.png” alt=“a > b” />\n',
      '<img src=“” alt=“a > b” />\n',
    ],
    [
      'an element whose curly-quoted value hides an opening brace',
      'Before <img src="/notes/shot.png" alt=“{” title="} > keep" /> after\n',
      'Before <img src="" alt=“{” title="} > keep" /> after\n',
    ],
    [
      'an image whose curly-quoted value holds a space',
      '<img src="/notes/shot.png" alt=“a b” />\n',
      '<img src="" alt=“a b” />\n',
    ],
    [
      'an html image whose spread holds a closing bracket',
      "Before <img src='/notes/shot.png' { > keep this sentence }> after\n",
      "Before <img src='' { > keep this sentence }> after\n",
    ],
    [
      'an html image whose expression holds a closing bracket',
      "Before <img src='/notes/shot.png' alt={a > b}> after\n",
      "Before <img src='' alt={a > b}> after\n",
    ],
    [
      'an element with an unquoted value whose expression holds a closing bracket',
      '<span w=1 src="/notes/shot.png" z={{a: 1} > 0} /> { after\n',
      '<span w=1 src="" z={{a: 1} > 0} /> { after\n',
    ],
  ])('keeps the text around %s', ([, before, after]) => {
    expect(removeAssetReferences(before, 'notes/page', ['notes/shot.png'])).toEqual({
      markdown: after,
      rewrites: 1,
    });
  });

  test.for([
    ['a component prop', '<File src="shot.png" size="2 KB" />', '<File src="" size="2 KB" />'],
    ['an anchor', '<a href="/notes/shot.png">get</a>', '<a href="">get</a>'],
    ['a member-expression component', '<ui.Image src="/notes/shot.png" />', '<ui.Image src="" />'],
    [
      'an image element that also references another file',
      '<img src="/notes/shot.png" href="/notes/keep.png" />',
      '<img src="" href="/notes/keep.png" />',
    ],
    [
      'a video poster',
      '<video src="/notes/clip.mp4" poster="/notes/shot.png" controls />',
      '<video src="/notes/clip.mp4" poster="" controls />',
    ],
    [
      'a video poster on a video with no source',
      "<video poster='shot.png' controls />",
      "<video poster='' controls />",
    ],
  ])('clears the attribute of %s and keeps the element', ([, before, after]) => {
    expect(removeAssetReferences(`${before}\n`, 'notes/page', ['notes/shot.png'])).toEqual({
      markdown: `${after}\n`,
      rewrites: 1,
    });
  });

  test('removes links to any of the given paths and counts each removal', () => {
    expect(
      removeAssetReferences(
        '![](/notes/shot.png) ![](/notes/pasted-1.png) ![](/notes/keep.png)\n',
        'notes/page.md',
        ['notes/shot.png', 'notes/pasted-1.png'],
      ),
    ).toEqual({ markdown: '  ![](/notes/keep.png)\n', rewrites: 2 });
  });

  test.for([
    ['a longer name', '![](/notes/shot.png.bak)'],
    ['a similar name', '![](/notes/shot-1.png)'],
    ['the same name in another folder', '![](/other/shot.png)'],
    ['a relative link from the page folder to another file', '![](../shot.png)'],
    ['a plain wiki link', '[[shot.png]]'],
    ['inline code', '`![](/notes/shot.png)`'],
    ['an image element in inline code', '`<img src="/notes/shot.png" />`'],
    ['an image element naming another file', '<img src="/notes/shot-1.png" />'],
    [
      'an image whose expression never closes on its line',
      '<img src="/notes/shot.png" onClick={() => alert("a{b")} />',
    ],
    [
      'an image whose quote reopens after its expression',
      "<img src=\"/notes/shot.png\" alt={'it\\'s }'} />",
    ],
    [
      'text after an element whose attribute holds a bracket',
      '<a title="<c"> src="/notes/shot.png" x" />',
    ],
    ['an external URL', '![](https://example.com/notes/shot.png)'],
    ['an html comment', '<!-- ![](/notes/shot.png) -->'],
    ['an html comment left open', '<!-- ![](/notes/shot.png)'],
    ['an escaped bracket', '!\\[](/notes/shot.png)'],
  ])('leaves %s untouched', ([, line]) => {
    const markdown = `${line}\n`;
    expect(removeAssetReferences(markdown, 'notes/page', ['notes/shot.png'])).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('leaves fenced code untouched', () => {
    const markdown = '```md\n![](/notes/shot.png)\n```\n';
    expect(removeAssetReferences(markdown, 'notes/page', ['notes/shot.png'])).toEqual({
      markdown,
      rewrites: 0,
    });
  });

  test('keeps a list marker whose item held only the link', () => {
    expect(
      removeAssetReferences('- ![](/notes/shot.png)\n- b\n', 'notes/page', ['notes/shot.png']),
    ).toEqual({
      markdown: '- \n- b\n',
      rewrites: 1,
    });
  });
});

describe('removeAssetCover', () => {
  test.for([
    ['plain', 'cover: /notes/shot.png'],
    ['double-quoted', 'cover: "/notes/shot.png"'],
    ['single-quoted', "cover: 'notes/shot.png'"],
    ['wiki form', "cover: '[[notes/shot.png|Hero]]'"],
    ['banner key', 'banner: ./notes/shot.png'],
    ['trailing comment', 'cover: /notes/shot.png   # hero'],
  ])('removes a %s cover and its position key, and nothing else', ([, line]) => {
    const page = (lines: string) =>
      `---\r\ntitle:   "Trip"   # spaced\r\n${lines}tags: [a,  b]\r\n---\r\nBody\r\n`;
    expect(
      removeAssetCover(page(`${line}\r\n${line.split(':')[0]}_y: 0.4\r\n`), ['notes/shot.png']),
    ).toEqual({ markdown: page(''), rewrites: 1 });
  });

  test('removes a cover without a position key and keeps a position key of a cover it keeps', () => {
    expect(
      removeAssetCover('---\nbanner: /keep.png\nbanner_y: 0.2\ncover: /notes/shot.png\n---\n', [
        'notes/shot.png',
      ]),
    ).toEqual({ markdown: '---\nbanner: /keep.png\nbanner_y: 0.2\n---\n', rewrites: 1 });
  });

  test('removes a cover naming any of the given paths', () => {
    expect(
      removeAssetCover('---\ncover: /notes/pasted-1.png\n---\n# Page\n', [
        'notes/shot.png',
        'notes/pasted-1.png',
      ]),
    ).toEqual({ markdown: '---\n---\n# Page\n', rewrites: 1 });
  });

  test.for([
    ['a different file', 'cover: /notes/shot-1.png'],
    ['a relative cover read from the project root', 'cover: shot.png'],
    ['a key that is not a cover', 'thumbnail: /notes/shot.png'],
    ['a nested cover key', 'page:\n  cover: /notes/shot.png'],
    ['a block scalar', 'cover: |\n  /notes/shot.png'],
    ['a URL', 'cover: https://example.com/notes/shot.png'],
  ])('leaves %s untouched', ([, line]) => {
    const markdown = `---\n${line}\ncover_y: 0.4\n---\n# Page\n`;
    expect(removeAssetCover(markdown, ['notes/shot.png'])).toEqual({ markdown, rewrites: 0 });
  });

  test.for([
    ['a flow-style frontmatter map', '---\n{cover: /notes/shot.png, title: Trip}\n---\n'],
    [
      'a cover whose anchor another key still aliases',
      '---\ncover: &hero /notes/shot.png\nog: *hero\n---\n',
    ],
  ])('leaves %s untouched', ([, markdown]) => {
    expect(removeAssetCover(markdown, ['notes/shot.png'])).toEqual({ markdown, rewrites: 0 });
  });

  test('a page without frontmatter or with broken frontmatter comes back byte for byte', () => {
    for (const markdown of [
      '![](/notes/shot.png)\ncover: /notes/shot.png\n',
      '---\ncover: [unclosed\n---\n',
    ]) {
      expect(removeAssetCover(markdown, ['notes/shot.png'])).toEqual({ markdown, rewrites: 0 });
    }
  });
});

describe('rename rewrites across canonically equivalent spellings', () => {
  const NFC = 'people/Ren\u00e9';
  const NFD = 'people/Rene\u0301';

  test('a markdown link spelled in NFC follows the NFD document it resolves to', () => {
    const context = createWikiRenameContext(
      ['notes.md', `${NFD}.md`],
      new Map([[`${NFD}.md`, 'archive/Rene\u0301.md']]),
    );
    const canonical = canonicalPathBeforeRename(context);
    expect(
      rewriteMarkdownLinksForDocumentRename(
        `See [R](./${NFC}.md#bio) and [[${NFC}]].\n`,
        'notes.md',
        `${NFD}.md`,
        'archive/Rene\u0301.md',
        canonical,
      ),
    ).toEqual({
      markdown: `See [R](./archive/Rene%CC%81.md#bio) and [[${NFC}]].\n`,
      rewrites: 1,
    });
  });

  test('without a before-rename lookup the comparison stays exact', () => {
    expect(
      rewriteMarkdownLinksForDocumentRename(
        `See [R](./${NFC}.md).\n`,
        'notes.md',
        `${NFD}.md`,
        'moved.md',
      ),
    ).toEqual({ markdown: `See [R](./${NFC}.md).\n`, rewrites: 0 });
  });

  test('a JSX src-ref spelled in NFC follows the NFD board it resolves to', () => {
    const context = createWikiRenameContext(['notes', NFD], new Map([[NFD, 'archive/Rene\u0301']]));
    expect(
      rewriteJsxSrcRefsForDocumentRename(
        `<Excalidraw src="/${NFC}" />\n`,
        'notes',
        NFD,
        'archive/Rene\u0301',
        canonicalPathBeforeRename(context),
      ),
    ).toEqual({ markdown: '<Excalidraw src="/archive/Rene\u0301" />\n', rewrites: 1 });
  });
});

describe('rewriteAssetReferencesForRename — the file block target', () => {
  test('a renamed file updates the bare-name target alongside src', () => {
    expect(
      rewriteAssetReferencesForRename(
        '<WikiEmbedFile src="spec.pdf" target="spec.pdf" size="12 KB" />\n',
        'a/note',
        'a/spec.pdf',
        'a/spec-v2.pdf',
        ['a/spec.pdf'],
      ),
    ).toEqual({
      markdown: '<WikiEmbedFile src="spec-v2.pdf" target="spec-v2.pdf" size="12 KB" />\n',
      rewrites: 2,
    });
  });

  test('a file moved without a new name keeps the bare-name target, which still resolves', () => {
    expect(
      rewriteAssetReferencesForRename(
        '<WikiEmbedFile src="spec.pdf" target="spec.pdf" />\n',
        'a/note',
        'a/spec.pdf',
        'b/spec.pdf',
        ['a/spec.pdf'],
      ),
    ).toEqual({
      markdown: '<WikiEmbedFile src="../b/spec.pdf" target="spec.pdf" />\n',
      rewrites: 1,
    });
  });

  test('a target is left alone when the block links a different file of the same name', () => {
    const markdown = '<WikiEmbedFile src="../other/spec.pdf" target="spec.pdf" />\n';
    expect(
      rewriteAssetReferencesForRename(markdown, 'a/note', 'a/spec.pdf', 'a/spec-v2.pdf', [
        'a/spec.pdf',
      ]),
    ).toEqual({ markdown, rewrites: 0 });
  });

  test('a new name the target quote cannot hold leaves the target as it was and the block still parses', () => {
    const mdManager = new MarkdownManager({ extensions: sharedExtensions });
    const { markdown, rewrites } = rewriteAssetReferencesForRename(
      '<WikiEmbedFile src="spec.pdf" target="spec.pdf" />\n',
      'a/note',
      'a/spec.pdf',
      `a/Bob's "x".pdf`,
      ['a/spec.pdf'],
    );
    expect(rewrites).toBe(1);
    expect(mdManager.parse(markdown).content?.[0]?.attrs?.props).toMatchObject({
      src: 'Bob%27s%20%22x%22.pdf',
      target: 'spec.pdf',
    });
  });

  test('a target on a tag that is not a file block is never rewritten', () => {
    const markdown = '<a href="spec.pdf" target="spec.pdf">spec</a>\n';
    expect(
      rewriteAssetReferencesForRename(markdown, 'a/note', 'a/spec.pdf', 'a/spec-v2.pdf', [
        'a/spec.pdf',
      ]),
    ).toEqual({ markdown: '<a href="spec-v2.pdf" target="spec.pdf">spec</a>\n', rewrites: 1 });
  });
});

describe('rewriteAssetReferencesForRename — decomposed Unicode spellings', () => {
  test('links spelled in NFD follow a file named in NFC', () => {
    const nfc = 'Noël famille.png';
    const nfd = nfc.normalize('NFD');
    const result = rewriteAssetReferencesForRename(
      `![a](<${nfd}>) ![b](${encodeURIComponent(nfd)}) <img src="${nfd}" />\n`,
      'photos/page',
      `photos/${nfc}`,
      'photos/renamed.png',
      [`photos/${nfc}`],
    );
    expect(result).toEqual({
      markdown: '![a](<renamed.png>) ![b](renamed.png) <img src="renamed.png" />\n',
      rewrites: 3,
    });
  });
});
