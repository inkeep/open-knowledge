import {
  MarkdownManager,
  resolveInternalHrefPath,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import {
  applyRenameMap,
  buildRenameMap,
  ManagedRenameCollisionError,
} from './apply-managed-rename.ts';
import { createWikiRenameContext, folderLinkDestinations } from './managed-rename-rewrite.ts';

const markdownManager = new MarkdownManager({ extensions: sharedExtensions });

function fileBlockProps(markdown: string): unknown {
  return markdownManager.parse(markdown).content?.[0]?.attrs?.props;
}

function rewriteInCorpus(content: string, source: string, renames: ReadonlyMap<string, string>) {
  return applyRenameMap(
    content,
    source,
    createWikiRenameContext([source, ...renames.keys()], renames),
  );
}

describe('buildRenameMap — collision detection', () => {
  test('builds a map for non-colliding entries', () => {
    const map = buildRenameMap([
      { from: 'a', to: 'b' },
      { from: 'c', to: 'd' },
    ]);
    expect(map.size).toBe(2);
    expect(map.get('a')).toBe('b');
    expect(map.get('c')).toBe('d');
  });

  test('handles a swap cycle without collision (different sources, different destinations)', () => {
    const map = buildRenameMap([
      { from: 'a', to: 'b' },
      { from: 'b', to: 'a' },
    ]);
    expect(map.size).toBe(2);
    expect(map.get('a')).toBe('b');
    expect(map.get('b')).toBe('a');
  });

  test('throws ManagedRenameCollisionError when two entries share a destination', () => {
    expect(() =>
      buildRenameMap([
        { from: 'a', to: 'shared' },
        { from: 'b', to: 'shared' },
      ]),
    ).toThrow(ManagedRenameCollisionError);
  });

  test('collision error carries the colliding paths', () => {
    let error: ManagedRenameCollisionError | undefined;
    try {
      buildRenameMap([
        { from: 'a', to: 'shared' },
        { from: 'b', to: 'shared' },
      ]);
    } catch (e) {
      if (e instanceof ManagedRenameCollisionError) error = e;
    }
    expect(error).toBeDefined();
    expect(error?.colliding).toEqual([{ existing: 'a', incoming: 'b', to: 'shared' }]);
  });

  test('collision error message includes the colliding paths', () => {
    try {
      buildRenameMap([
        { from: 'articles/x', to: 'essays/x' },
        { from: 'notes/x', to: 'essays/x' },
      ]);
      throw new Error('expected ManagedRenameCollisionError');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      expect(msg).toContain('articles/x');
      expect(msg).toContain('notes/x');
      expect(msg).toContain('essays/x');
    }
  });

  test('multiple entries collide on different destinations — all reported', () => {
    let error: ManagedRenameCollisionError | undefined;
    try {
      buildRenameMap([
        { from: 'a', to: 'x' },
        { from: 'b', to: 'x' },
        { from: 'c', to: 'y' },
        { from: 'd', to: 'y' },
      ]);
    } catch (e) {
      if (e instanceof ManagedRenameCollisionError) error = e;
    }
    expect(error?.colliding).toHaveLength(2);
  });
});

describe('applyRenameMap — single-entry rewrites', () => {
  test('rewrites wiki-links for a single entry', () => {
    const result = rewriteInCorpus(
      'See [[old-page]] and [[other]].\n',
      'source',
      new Map([['old-page', 'new-page']]),
    );
    expect(result.markdown).toBe('See [[new-page|old-page]] and [[other]].\n');
    expect(result.rewrites).toBe(1);
  });

  test('rewrites does not touch unrelated content', () => {
    const result = rewriteInCorpus(
      '# Title\n\nNo links here.\n',
      'source',
      new Map([['old', 'new']]),
    );
    expect(result.markdown).toBe('# Title\n\nNo links here.\n');
    expect(result.rewrites).toBe(0);
  });

  test('skips identity entries (from === to)', () => {
    const result = rewriteInCorpus('See [[same]].\n', 'source', new Map([['same', 'same']]));
    expect(result.markdown).toBe('See [[same]].\n');
    expect(result.rewrites).toBe(0);
  });
});

describe('applyRenameMap — multi-entry rewrites', () => {
  test('rewrites all entries in a multi-entry map', () => {
    const result = rewriteInCorpus(
      'See [[A]] and [[B]] and [[C]].\n',
      'source',
      new Map([
        ['A', 'X'],
        ['B', 'Y'],
        ['C', 'Z'],
      ]),
    );
    expect(result.markdown).toBe('See [[X|A]] and [[Y|B]] and [[Z|C]].\n');
    expect(result.rewrites).toBe(3);
  });

  test('swap cycle ({A→B, B→A}) preserves destinations and display text', () => {
    const result = rewriteInCorpus(
      'See [[A]] and [[B]].\n',
      'source',
      new Map([
        ['A', 'B'],
        ['B', 'A'],
      ]),
    );
    expect(result.markdown).toBe('See [[B|A]] and [[A|B]].\n');
    expect(result.rewrites).toBe(2);
  });

  test('swap cycle with multiple references each preserves both directions', () => {
    const result = rewriteInCorpus(
      'A1: [[A]]\nA2: [[A]]\nB1: [[B]]\nB2: [[B]]\n',
      'source',
      new Map([
        ['A', 'B'],
        ['B', 'A'],
      ]),
    );
    expect(result.markdown).toBe('A1: [[B|A]]\nA2: [[B|A]]\nB1: [[A|B]]\nB2: [[A|B]]\n');
    expect(result.rewrites).toBe(4);
  });

  test('three-way cycle ({A→B, B→C, C→A}) preserves correct mapping', () => {
    const result = rewriteInCorpus(
      '[[A]] [[B]] [[C]]\n',
      'source',
      new Map([
        ['A', 'B'],
        ['B', 'C'],
        ['C', 'A'],
      ]),
    );
    expect(result.markdown).toBe('[[B|A]] [[C|B]] [[A|C]]\n');
    expect(result.rewrites).toBe(3);
  });

  test('counts each wiki link once across a multi-entry rename', () => {
    const result = rewriteInCorpus(
      'See [[A]] [[A]] [[B]].\n',
      'source',
      new Map([
        ['A', 'X'],
        ['B', 'Y'],
      ]),
    );
    expect(result.markdown).toBe('See [[X|A]] [[X|A]] [[Y|B]].\n');
    expect(result.rewrites).toBe(3);
  });

  test('preserves frontmatter unchanged across rewrites', () => {
    const result = rewriteInCorpus(
      `---\ntitle: Doc\n---\n\nSee [[A]].\n`,
      'source',
      new Map([['A', 'X']]),
    );
    expect(result.markdown).toBe(`---\ntitle: Doc\n---\n\nSee [[X|A]].\n`);
    expect(result.rewrites).toBe(1);
  });

  test('rewrites Mirror src for a renamed source doc', () => {
    const result = rewriteInCorpus(
      '<Mirror src="api-spec" anchor="intro" />\n',
      'viewer-doc',
      new Map([['api-spec', 'api-reference']]),
    );
    expect(result.markdown).toBe('<Mirror src="api-reference" anchor="intro" />\n');
    expect(result.rewrites).toBe(1);
  });

  test('rewrites Mirror src alongside wiki + markdown links in the same body', () => {
    const result = rewriteInCorpus(
      'See [[api-spec]] and [docs](./api-spec.md):\n<Mirror src="api-spec" anchor="dep" />\n',
      'viewer-doc.md',
      new Map([['api-spec.md', 'api-reference.md']]),
    );
    expect(result.markdown).toBe(
      'See [[api-reference|api-spec]] and [docs](./api-reference.md):\n<Mirror src="api-reference" anchor="dep" />\n',
    );
    expect(result.rewrites).toBe(3);
  });

  test('Mirror rewrite cooperates with frontmatter strip', () => {
    const result = rewriteInCorpus(
      `---\ntitle: Doc\n---\n\n<Mirror src="A" anchor="x" />\n`,
      'source',
      new Map([['A', 'B']]),
    );
    expect(result.markdown).toBe(`---\ntitle: Doc\n---\n\n<Mirror src="B" anchor="x" />\n`);
    expect(result.rewrites).toBe(1);
  });

  test('rewrites a doc-relative Excalidraw src for a renamed board', () => {
    const result = rewriteInCorpus(
      '<Excalidraw src="board.excalidraw" />\n',
      'notes/index',
      new Map([['notes/board.excalidraw', 'notes/sketch.excalidraw']]),
    );
    expect(result.markdown).toBe('<Excalidraw src="sketch.excalidraw" />\n');
    expect(result.rewrites).toBe(1);
  });

  test('self-rename recomputes a doc-relative Excalidraw src for the new location', () => {
    const result = rewriteInCorpus(
      '<Excalidraw src="board.excalidraw" />\n',
      'notes/index',
      new Map([['notes/index', 'archive/index']]),
    );
    expect(result.markdown).toBe('<Excalidraw src="../notes/board.excalidraw" />\n');
    expect(result.rewrites).toBe(1);
  });

  test('folder move carrying both doc and board keeps the doc-relative src stable', () => {
    const result = rewriteInCorpus(
      '<Excalidraw src="board.excalidraw" />\n',
      'notes/index',
      new Map([
        ['notes/index', 'archive/index'],
        ['notes/board.excalidraw', 'archive/board.excalidraw'],
      ]),
    );
    expect(result.markdown).toBe('<Excalidraw src="board.excalidraw" />\n');
  });
});

describe('relative Markdown page links after a rename', () => {
  test.each([
    {
      location: 'one level inside the folder',
      source: 'Notes/Guide/Overview.md',
      before: '../Guide%20Draft.md',
      after: '../Guide.md',
    },
    {
      location: 'two levels inside the folder',
      source: 'Notes/Guide/Topics/Details.md',
      before: '../../Guide%20Draft.md',
      after: '../../Guide.md',
    },
    {
      location: 'outside the folder',
      source: 'Notes/Index.md',
      before: 'Guide%20Draft.md',
      after: 'Guide.md',
    },
  ])(
    'keeps an incoming link from $location pointing to the renamed page',
    ({ source, before, after }) => {
      const result = rewriteInCorpus(
        `[Guide](${before})\n`,
        source,
        new Map([['Notes/Guide Draft.md', 'Notes/Guide.md']]),
      );

      expect(result.markdown).toBe(`[Guide](${after})\n`);
    },
  );

  test('keeps an outbound link pointing to the same page when its source moves', () => {
    const renames = new Map([['Draft', 'Guide/Topics/Overview']]);
    const context = createWikiRenameContext(['Draft', 'Guide'], renames);
    const result = applyRenameMap('[Guide](Guide.md)\n', 'Draft', context);

    expect(result.markdown).toBe('[Guide](../../Guide.md)\n');
  });

  test.each([
    { location: 'one level inside it', destination: 'Guide.v1/Overview' },
    { location: 'two levels inside it', destination: 'Guide.v1/Topics/Overview' },
    { location: 'outside it', destination: 'Archive/Draft' },
  ])(
    'keeps a trailing-slash link to a stationary dotted folder when its source moves $location',
    ({ destination }) => {
      const before = '[Guide](Guide.v1/)\n';
      expect(resolveInternalHrefPath('Guide.v1/', 'Draft')?.documentPath).toBe('Guide.v1');
      const renames = new Map([['Draft', destination]]);
      const context = createWikiRenameContext(['Draft', 'Guide.v1/Intro'], renames);

      const result = applyRenameMap(before, 'Draft', context);
      const href = /^\[Guide\]\((.*)\)\n$/.exec(result.markdown)?.[1];

      expect(href).toBeDefined();
      expect(href).toMatch(/\/$/);
      expect(resolveInternalHrefPath(href ?? '', destination)?.documentPath).toBe('Guide.v1');
    },
  );

  test('keeps an angle-bracket folder link with a space after its slash resolving when its source moves', () => {
    expect(resolveInternalHrefPath('Guide.v1/ ', 'Draft')?.documentPath).toBe('Guide.v1');
    const renames = new Map([['Draft', 'Archive/Draft']]);
    const context = createWikiRenameContext(['Draft', 'Guide.v1/Intro'], renames);

    const result = applyRenameMap('[Guide](<Guide.v1/ >)\n', 'Draft', context);
    const match = /^\[Guide\]\((?:<(.*)>|(.*))\)\n$/.exec(result.markdown);
    const href = match?.[1] ?? match?.[2];

    expect(href).toBeDefined();
    expect(resolveInternalHrefPath(href ?? '', 'Archive/Draft')?.documentPath).toBe('Guide.v1');
  });

  test('keeps the .md form of an angle-bracket page link with a trailing space when its source moves', () => {
    expect(resolveInternalHrefPath('Notes.md ', 'Draft')?.documentPath).toBe('Notes.md');
    const renames = new Map([['Draft', 'Archive/Draft']]);
    const context = createWikiRenameContext(['Draft', 'Notes'], renames);

    const result = applyRenameMap('[Notes](<Notes.md >)\n', 'Draft', context);
    const match = /^\[Notes\]\((?:<(.*)>|(.*))\)\n$/.exec(result.markdown);
    const href = match?.[1] ?? match?.[2];

    expect(href).toBeDefined();
    expect(resolveInternalHrefPath(href ?? '', 'Archive/Draft')?.documentPath).toBe('Notes.md');
    expect(href?.trim()).toMatch(/\.md$/);
  });

  test('keeps an incoming slash link on the renamed page when its same-named folder later moves', () => {
    expect(resolveInternalHrefPath('Draft/', 'hub')?.documentPath).toBe('Draft');
    const pageRenames = new Map([['Draft', 'Guide']]);
    const pageRename = applyRenameMap(
      '[Guide](Draft/)\n',
      'hub',
      createWikiRenameContext(['Draft', 'Guide/Intro', 'hub'], pageRenames),
    );
    const renamedHref = /^\[Guide\]\((.*)\)\n$/.exec(pageRename.markdown)?.[1];
    expect(resolveInternalHrefPath(renamedHref ?? '', 'hub')?.documentPath).toBe('Guide');

    const folderRenames = new Map([['Guide/Intro', 'Manual/Intro']]);
    const folderContext = createWikiRenameContext(['Guide', 'Guide/Intro', 'hub'], folderRenames);
    const folderMove = applyRenameMap(
      pageRename.markdown,
      'hub',
      folderContext,
      new Map(),
      folderLinkDestinations(new Map([['Guide', 'Manual']]), folderRenames.keys(), folderContext),
    );
    const movedHref = /^\[Guide\]\((.*)\)\n$/.exec(folderMove.markdown)?.[1];

    expect(resolveInternalHrefPath(movedHref ?? '', 'hub')?.documentPath).toBe('Guide');
  });

  test('keeps an incoming slash link resolving to a page renamed to a dotted name', () => {
    expect(resolveInternalHrefPath('Draft/', 'hub.md')?.documentPath).toBe('Draft');
    const result = rewriteInCorpus(
      '[Guide](Draft/)\n',
      'hub.md',
      new Map([['Draft.md', 'Guide.v1.md']]),
    );
    const href = /^\[Guide\]\((.*)\)\n$/.exec(result.markdown)?.[1];

    expect(href).toBeDefined();
    expect(resolveInternalHrefPath(href ?? '', 'hub.md')?.documentPath).toBe('Guide.v1.md');
  });

  test('keeps an extensionless link resolving to a page renamed to a dotted name', () => {
    expect(resolveInternalHrefPath('Draft', 'hub.md')?.documentPath).toBe('Draft');
    const result = rewriteInCorpus(
      '[Guide](Draft)\n',
      'hub.md',
      new Map([['Draft.md', 'Guide.v1.md']]),
    );
    const href = /^\[Guide\]\((.*)\)\n$/.exec(result.markdown)?.[1];

    expect(href).toBeDefined();
    expect(resolveInternalHrefPath(href ?? '', 'hub.md')?.documentPath).toBe('Guide.v1.md');
  });

  test('keeps an extensionless link pointing to the page beside its namesake folder', () => {
    const result = rewriteInCorpus(
      '[Guide](../Draft)\n',
      'Notes/Guide/Overview',
      new Map([['Notes/Draft', 'Notes/Guide']]),
    );

    expect(result.markdown).toBe('[Guide](../Guide)\n');
  });

  test('renaming an .mdx page rewrites an extensionless link to it and leaves a link written with .md alone', () => {
    const result = rewriteInCorpus(
      '[Guide](Draft.md) and [bare](Draft)\n',
      'Notes/Index.md',
      new Map([['Notes/Draft.mdx', 'Notes/Guide.mdx']]),
    );

    expect(result.markdown).toBe('[Guide](Draft.md) and [bare](Guide)\n');
  });

  test('keeps a nested MDX link pointing to the renamed file with its query and fragment', () => {
    const result = rewriteInCorpus(
      '[Guide](../../Draft.mdx?view=full#setup)\n',
      'Notes/Field Guide/Topics/Details.md',
      new Map([['Notes/Draft.mdx', 'Notes/Field Guide.mdx']]),
    );

    expect(result.markdown).toBe('[Guide](../../Field%20Guide.mdx?view=full#setup)\n');
  });
});

describe('applyRenameMap — outbound link recomputation when source doc moves', () => {
  test('recomputes outbound markdown link to non-renamed target when source moves folders', () => {
    const result = rewriteInCorpus(
      'See [Picasso](./picasso.md).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe('See [Picasso](../artists/picasso.md).\n');
    expect(result.rewrites).toBe(1);
  });

  test('recomputes multiple outbound markdown links in one body', () => {
    const result = rewriteInCorpus(
      ['# Header', '', '[A](./a.md), [B](./b.md), and [C](../shared/c.md)', ''].join('\n'),
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe(
      [
        '# Header',
        '',
        '[A](../artists/a.md), [B](../artists/b.md), and [C](../shared/c.md)',
        '',
      ].join('\n'),
    );
    expect(result.rewrites).toBe(2);
  });

  test('preserves anchors and query strings on outbound recomputation', () => {
    const result = rewriteInCorpus(
      'See [Section](./other.md#install?tab=api).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe('See [Section](../artists/other.md#install?tab=api).\n');
    expect(result.rewrites).toBe(1);
  });

  test('preserves .mdx extension on outbound recomputation', () => {
    const result = rewriteInCorpus(
      'See [Component](./widget.mdx).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe('See [Component](../artists/widget.mdx).\n');
    expect(result.rewrites).toBe(1);
  });

  test('preserves angle brackets on outbound recomputation', () => {
    const result = rewriteInCorpus(
      'See [Spaced](<./other.md>).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe('See [Spaced](<../artists/other.md>).\n');
    expect(result.rewrites).toBe(1);
  });

  test('leaves external URLs, anchor-only links, and root-absolute links unchanged', () => {
    const result = rewriteInCorpus(
      [
        '[Ext](https://example.com)',
        '[Anchor](#section)',
        '[Mailto](mailto:hi@example.com)',
        '[Abs](/docs/foo.md)',
        '',
      ].join('\n'),
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe(
      [
        '[Ext](https://example.com)',
        '[Anchor](#section)',
        '[Mailto](mailto:hi@example.com)',
        '[Abs](/docs/foo.md)',
        '',
      ].join('\n'),
    );
    expect(result.rewrites).toBe(0);
  });

  test('skips outbound recomputation inside fenced code blocks', () => {
    const result = rewriteInCorpus(
      ['```md', '[Code](./other.md)', '```', '', '[Real](./other.md)', ''].join('\n'),
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe(
      ['```md', '[Code](./other.md)', '```', '', '[Real](../artists/other.md)', ''].join('\n'),
    );
    expect(result.rewrites).toBe(1);
  });

  test('skips outbound recomputation inside inline code spans', () => {
    const result = rewriteInCorpus(
      'Inline `[Skip](./other.md)` and live [Real](./other.md).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'venues/some-file']]),
    );
    expect(result.markdown).toBe(
      'Inline `[Skip](./other.md)` and live [Real](../artists/other.md).\n',
    );
    expect(result.rewrites).toBe(1);
  });

  test('same-folder rename leaves outbound markdown links untouched', () => {
    const result = rewriteInCorpus(
      'See [Picasso](./picasso.md).\n',
      'artists/some-file',
      new Map([['artists/some-file', 'artists/some-other-file']]),
    );
    expect(result.markdown).toBe('See [Picasso](./picasso.md).\n');
    expect(result.rewrites).toBe(0);
  });

  test('source moves AND target also renamed — both rewrites compose correctly', () => {
    const result = rewriteInCorpus(
      'See [Picasso](./picasso.md).\n',
      'artists/some-file.md',
      new Map([
        ['artists/some-file.md', 'venues/some-file.md'],
        ['artists/picasso.md', 'galleries/picasso.md'],
      ]),
    );
    expect(result.markdown).toBe('See [Picasso](../galleries/picasso.md).\n');
    expect(result.rewrites).toBe(1);
  });

  test('moved doc with self-link resolves correctly post-move', () => {
    const result = rewriteInCorpus(
      '[self](./some-file.md)\n',
      'artists/some-file.md',
      new Map([['artists/some-file.md', 'venues/some-file.md']]),
    );
    expect(result.markdown).toContain('some-file.md');
    expect(result.rewrites).toBeGreaterThan(0);
    expect(result.markdown).not.toContain('../artists/some-file');
  });

  test('image refs are handled by the self-rename pass (not double-recomputed)', () => {
    const result = rewriteInCorpus(
      '![first draft](first-draft.png)\n',
      'docs/meeting-notes',
      new Map([['docs/meeting-notes', 'archive/2026/meeting-notes']]),
    );
    expect(result.markdown).toBe('![first draft](../../docs/first-draft.png)\n');
    expect(result.rewrites).toBe(1);
  });
});

describe('applyRenameMap across canonically equivalent spellings', () => {
  test('an NFC markdown link to an NFD document is rewritten when that document is renamed', () => {
    const nfd = 'people/Rene\u0301.md';
    const result = rewriteInCorpus(
      'See [R](./people/Ren\u00e9.md) and [[people/Ren\u00e9]].\n',
      'notes.md',
      new Map([[nfd, 'archive/Rene\u0301.md']]),
    );
    expect(result).toEqual({
      markdown: 'See [R](./archive/Rene%CC%81.md) and [[archive/Rene\u0301|people/Ren\u00e9]].\n',
      rewrites: 2,
    });
  });
});

describe("applyRenameMap — a moved page's own links in every form", () => {
  const moveNote = (content: string) =>
    rewriteInCorpus(content, 'a/note', new Map([['a/note', 'b/note']]));

  test.each([
    ['[file](pic.png)', '[file](../a/pic.png)', 1],
    ['![dot](./pic.png)', '![dot](../a/pic.png)', 1],
    ['<img src="pic.png" />', '<img src="../a/pic.png" />', 1],
    [
      '<video src="clip.mp4" poster="still.png" controls />',
      '<video src="../a/clip.mp4" poster="../a/still.png" controls />',
      2,
    ],
    ['<a href="spec.pdf">spec</a>', '<a href="../a/spec.pdf">spec</a>', 1],
    [
      '<WikiEmbedFile src="spec.pdf" target="spec.pdf" size="12 KB" />',
      '<WikiEmbedFile src="../a/spec.pdf" target="spec.pdf" size="12 KB" />',
      1,
    ],
    [
      '<WikiEmbedFile src="./docs/spec.pdf" target="assets/spec.pdf" />',
      '<WikiEmbedFile src="../a/docs/spec.pdf" target="assets/spec.pdf" />',
      1,
    ],
  ])('rebases %s', (before, after, rewrites) => {
    expect(moveNote(`${before}\n`)).toEqual({ markdown: `${after}\n`, rewrites });
  });

  test('leaves links that still resolve, external links and code untouched', () => {
    const content = [
      '![[pic.png]]',
      '![root](/a/pic.png)',
      '<a href="https://example.com" target="_blank">x</a>',
      '[top](#heading) [mail](mailto:x@example.com)',
      '`![](pic.png)`',
      '',
    ].join('\n');
    expect(moveNote(content)).toEqual({ markdown: content, rewrites: 0 });
  });

  test('links between items that moved together stay byte-identical', () => {
    const content = '![](pic2.png) ![](./pic2.png) <img src="pic2.png" /> [s](./sib.md)\n';
    const result = applyRenameMap(
      content,
      'c/inner.md',
      createWikiRenameContext(
        ['c/inner.md', 'c/sib.md'],
        new Map([
          ['c/inner.md', 'd/inner.md'],
          ['c/sib.md', 'd/sib.md'],
        ]),
      ),
      new Map([['c/pic2.png', 'd/pic2.png']]),
    );
    expect(result).toEqual({ markdown: content, rewrites: 0 });
  });

  test('links to co-moved items stored with decomposed names stay byte-identical', () => {
    const content = '![](<Noël.png>) ![](./Noël.png) [r](./René.md)\n';
    const result = applyRenameMap(
      content,
      'c/inner.md',
      createWikiRenameContext(
        ['c/inner.md', 'c/René.md'],
        new Map([
          ['c/inner.md', 'd/inner.md'],
          ['c/René.md', 'd/René.md'],
        ]),
      ),
      new Map([['c/Noël.png', 'd/Noël.png']]),
    );
    expect(result).toEqual({ markdown: content, rewrites: 0 });
  });

  test('a moved page follows a swap of the pages it links to', () => {
    const result = applyRenameMap(
      '[1](../x/one.md) [2](../x/two.md)\n',
      'a/note.md',
      createWikiRenameContext(
        ['a/note.md', 'x/one.md', 'x/two.md'],
        new Map([
          ['a/note.md', 'b/note.md'],
          ['x/one.md', 'x/two.md'],
          ['x/two.md', 'x/one.md'],
        ]),
      ),
    );
    expect(result).toEqual({ markdown: '[1](../x/two.md) [2](../x/one.md)\n', rewrites: 2 });
  });

  test('a moved page encodes its file URL and preserves the brain target', () => {
    const result = applyRenameMap(
      '<WikiEmbedFile src="./spec.pdf" target="./spec.pdf" />\n',
      `it's "x"/note`,
      createWikiRenameContext([`it's "x"/note`], new Map([[`it's "x"/note`, 'b/note']])),
    );
    expect(result.rewrites).toBe(1);
    expect(fileBlockProps(result.markdown)).toMatchObject({
      src: '../it%27s%20%22x%22/spec.pdf',
      target: './spec.pdf',
    });
  });

  test('a moved page preserves an unquoted brain target while encoding its URL', () => {
    expect(
      applyRenameMap(
        '<WikiEmbedFile src=./spec.pdf target=./spec.pdf />\n',
        'my notes/note',
        createWikiRenameContext(['my notes/note'], new Map([['my notes/note', 'b/note']])),
      ),
    ).toEqual({
      markdown: '<WikiEmbedFile src=../my%20notes/spec.pdf target=./spec.pdf />\n',
      rewrites: 1,
    });
  });

  test('a folder move that changes depth rebases links that leave the folder', () => {
    const result = applyRenameMap(
      '[f](../root.pdf) <img src="../root.png" /> ![](pic2.png)\n',
      'c/inner',
      createWikiRenameContext(['c/inner'], new Map([['c/inner', 'x/d/inner']])),
      new Map([['c/pic2.png', 'x/d/pic2.png']]),
    );
    expect(result).toEqual({
      markdown: '[f](../../root.pdf) <img src="../../root.png" /> ![](pic2.png)\n',
      rewrites: 2,
    });
  });
});
