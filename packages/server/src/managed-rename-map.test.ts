import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { prependFrontmatter, stripFrontmatter } from '@inkeep/openknowledge-core/rename-links';
import { describe, expect, test } from 'vitest';
import { resolveJsxSrcRefTarget } from './jsx-src-ref-tags.ts';
import { applyRenameMap } from './managed-rename-map.ts';
import {
  type CanonicalDocName,
  canonicalDocNameBeforeRename,
  createWikiRenameContext,
  folderLinkDestinations,
  rebaseFileReferencesForSourceMove,
  rewriteJsxSrcRefsForDocumentRename,
  rewriteMarkdownLinksForDocumentRename,
  rewriteOutboundMarkdownLinksForSourceMove,
  rewriteWikiLinksForRenameMap,
  type WikiRenameContext,
} from './managed-rename-rewrite.ts';

function renameOnePass(
  markdown: string,
  sourceDocName: string,
  oldDocName: string,
  newDocName: string,
  canonical: CanonicalDocName,
  markdownLinks: boolean,
) {
  const { frontmatter, body } = stripFrontmatter(markdown);
  const links = markdownLinks
    ? rewriteMarkdownLinksForDocumentRename(
        body,
        sourceDocName,
        oldDocName,
        newDocName,
        canonical,
        {
          rebaseContainingDocImages: false,
        },
      )
    : { markdown: body, rewrites: 0 };
  const jsx = rewriteJsxSrcRefsForDocumentRename(
    links.markdown,
    sourceDocName,
    oldDocName,
    newDocName,
    canonical,
  );
  return {
    markdown: prependFrontmatter(frontmatter, jsx.markdown),
    rewrites: links.rewrites + jsx.rewrites,
  };
}

function applyRenameMapRenameByRename(
  content: string,
  currentDocName: string,
  wikiContext: WikiRenameContext,
  movedFiles: ReadonlyMap<string, string>,
) {
  const { frontmatter, body } = stripFrontmatter(content);
  const wiki = rewriteWikiLinksForRenameMap(body, currentDocName, wikiContext);
  const canonical = canonicalDocNameBeforeRename(wikiContext);
  let markdown = prependFrontmatter(frontmatter, wiki.markdown);
  let rewrites = wiki.rewrites;
  let selfRenamedTo: string | undefined;
  const otherRenames: [string, string][] = [];
  for (const [from, to] of wikiContext.renames) {
    if (from === to) continue;
    if (from === currentDocName) selfRenamedTo = to;
    else otherRenames.push([from, to]);
  }
  if (selfRenamedTo !== undefined) {
    const self = renameOnePass(
      markdown,
      currentDocName,
      currentDocName,
      selfRenamedTo,
      canonical,
      true,
    );
    rewrites += self.rewrites;
    const targets = { pages: wikiContext.renames, files: movedFiles, canonical };
    const split = stripFrontmatter(self.markdown);
    const outbound = rewriteOutboundMarkdownLinksForSourceMove(
      split.body,
      currentDocName,
      selfRenamedTo,
      targets,
    );
    const files = rebaseFileReferencesForSourceMove(
      outbound.markdown,
      currentDocName,
      selfRenamedTo,
      targets,
    );
    markdown = prependFrontmatter(split.frontmatter, files.markdown);
    rewrites += outbound.rewrites + files.rewrites;
  }
  const source = selfRenamedTo ?? currentDocName;
  const markdownLinks = selfRenamedTo === undefined;
  const placeholders = new Map<string, string>();
  for (const [from, to] of otherRenames) {
    const placeholder = `__OK_RENAME_${randomUUID().replaceAll('-', '')}__`;
    const pass = renameOnePass(markdown, source, from, placeholder, canonical, markdownLinks);
    if (pass.rewrites > 0) {
      markdown = pass.markdown;
      rewrites += pass.rewrites;
      placeholders.set(placeholder, to);
    }
  }
  for (const [placeholder, to] of placeholders)
    markdown = renameOnePass(markdown, source, placeholder, to, canonical, markdownLinks).markdown;
  return { markdown, rewrites };
}

const DOCS = [
  'index',
  'docs/a',
  'docs/Guide',
  'docs/sub/b',
  'docs/naïve',
  'docs/board.excalidraw',
  'docs/sub/sketch.excalidraw',
  'notes/c',
  'notes/café',
  'archive/old',
] as const;

function relative(from: string, to: string): string {
  const dir = posix.dirname(from);
  return posix.relative(dir === '.' ? '' : dir, to) || posix.basename(to);
}

function encoded(path: string): string {
  return path
    .split('/')
    .map((segment) => (segment === '..' ? segment : encodeURIComponent(segment)))
    .join('/');
}

function linkForms(source: string, target: string): string[] {
  const rel = relative(source, target);
  return [
    `[rel](${encoded(rel)}.md)`,
    `[dot](./${encoded(rel)}.md)`,
    `[bare](${encoded(rel)})`,
    `[abs](/${encoded(target)})`,
    `[anchored](/${encoded(target)}.md#part)`,
    `[query](${encoded(rel)}.md?view=1#x "title")`,
    `[angle](<${rel}.md>)`,
    `[upper](/${encoded(target.toUpperCase())})`,
    `[nfd](/${encoded(target.normalize('NFD'))})`,
    `[[${target}]]`,
    `[[${posix.basename(target)}]]`,
    `[[${target}|alias]]`,
    `[[${target}#heading]]`,
    `![[${target}]]`,
    `<Mirror src="${target}" anchor="i" />`,
    `<Excalidraw src="${rel}" />`,
    `<Excalidraw src="./${rel}" />`,
    `<Excalidraw src="/${target}" />`,
    `\`[code](/${target})\``,
    `| [[${target}]] | [t](/${encoded(target)}) |`,
  ];
}

function pageFor(source: string): string {
  const lines = ['---', 'title: "[x](/docs/a)"', 'cover: docs/img/pic.png', '---', ''];
  for (const target of DOCS) lines.push(`- ${linkForms(source, target).join(' ')}`);
  lines.push('', '```', `[fenced](/docs/a) [[docs/a]]`, '```', '');
  lines.push(`__OK_RENAME_${'0'.repeat(32)}__ [p](/__OK_RENAME_${'0'.repeat(32)}__)`);
  lines.push('![img](img/pic.png) ![up](../img/pic.png)', '');
  return lines.join('\n');
}

function folder(from: string, to: string): Map<string, string> {
  return new Map(
    DOCS.filter((name) => name.startsWith(`${from}/`)).map((name) => [
      name,
      `${to}${name.slice(from.length)}`,
    ]),
  );
}

const RENAMES: Record<string, Map<string, string>> = {
  'folder moved out': folder('docs', 'archive/docs'),
  'folder moved into another folder': folder('notes', 'docs/notes'),
  'nested folder moved up': folder('docs/sub', 'sub'),
  'folder renamed in place': folder('docs', 'Docs2'),
  'single page renamed': new Map([['docs/a', 'docs/renamed-a']]),
  'single page moved across folders': new Map([['notes/c', 'docs/sub/c']]),
  'page moved to the root': new Map([['docs/sub/b', 'b']]),
  'board renamed': new Map([['docs/board.excalidraw', 'docs/plan.excalidraw']]),
  'with identity entries': new Map([
    ['docs/a', 'docs/a'],
    ['notes/c', 'archive/c'],
  ]),
  'chain of unrelated pages': new Map([
    ['docs/a', 'notes/c'],
    ['notes/c', 'archive/old'],
    ['archive/old', 'docs/a'],
  ]),
};

const MOVED_FILES = new Map([
  ['docs/img/pic.png', 'archive/docs/img/pic.png'],
  ['img/pic.png', 'media/pic.png'],
]);

function chained(renames: ReadonlyMap<string, string>, source: string): boolean {
  const to = renames.get(source);
  return to !== undefined && to !== source && renames.has(to) && renames.get(to) !== to;
}

describe('applyRenameMap matches rewriting the rename map one rename at a time', () => {
  const cases = Object.entries(RENAMES).flatMap(([map, renames]) =>
    [...DOCS, 'elsewhere/page']
      .filter((source) => !chained(renames, source))
      .flatMap((source) =>
        [new Map<string, string>(), MOVED_FILES].map((movedFiles) => ({
          map,
          source,
          renames,
          movedFiles,
          assets: movedFiles.size > 0,
        })),
      ),
  );

  test.each(cases)(
    '$map, page $source, assets moved: $assets',
    ({ source, renames, movedFiles }) => {
      const names = new Set([...DOCS, source, ...renames.keys()]);
      const content = pageFor(source);

      const expected = applyRenameMapRenameByRename(
        content,
        source,
        createWikiRenameContext(names, renames),
        movedFiles,
      );
      const actual = applyRenameMap(
        content,
        source,
        createWikiRenameContext(names, renames),
        movedFiles,
      );

      expect(actual).toEqual(expected);
    },
  );

  test('the corpus exercises every rename', () => {
    const rewritten = cases.filter(({ source, renames, movedFiles }) => {
      const names = new Set([...DOCS, source, ...renames.keys()]);
      return (
        applyRenameMap(pageFor(source), source, createWikiRenameContext(names, renames), movedFiles)
          .rewrites > 0
      );
    });
    expect(new Set(rewritten.map(({ map }) => map))).toEqual(new Set(Object.keys(RENAMES)));
  });
});

describe('a page that moves onto a name another rename vacates', () => {
  const renames = new Map([
    ['docs/sub/b', 'notes/c'],
    ['notes/c', 'docs/sub/b'],
  ]);
  const content = [
    '<Excalidraw src="../board.excalidraw" />',
    '<Excalidraw src="sketch.excalidraw" />',
    '',
  ].join('\n');
  const names = new Set([...DOCS, ...renames.keys()]);

  test('keeps its relative JSX refs pointing at the same boards from its new folder', () => {
    const { markdown } = applyRenameMap(
      content,
      'docs/sub/b',
      createWikiRenameContext(names, renames),
    );
    const excalidraw = {
      tagName: 'Excalidraw',
      attrName: 'src',
      resolution: 'doc-relative',
    } as const;
    const targets = [...markdown.matchAll(/src="([^"]*)"/g)].map(([, value]) =>
      resolveJsxSrcRefTarget(excalidraw, value ?? '', 'notes/c'),
    );

    expect(targets).toEqual(['docs/board.excalidraw', 'docs/sub/sketch.excalidraw']);
    expect(markdown).not.toContain('__OK_RENAME_');
  });
});

describe('a folder renamed onto the name of a page that stays put', () => {
  const pages = new Set(['moved', 'moving/a', 'hub']);
  const renames = new Map([['moving/a', 'moved/a']]);
  const context = createWikiRenameContext(pages, renames);
  const folders = folderLinkDestinations(new Map([['moving', 'moved']]), renames.keys(), context);

  test('a bare folder link from an outside page keeps naming the folder', () => {
    const { markdown } = applyRenameMap(
      '[bare](moving) [root](/moving) [slash](moving/) [page](moved)\n',
      'hub',
      context,
      new Map(),
      folders,
    );

    expect(markdown).toBe('[bare](moved/) [root](/moved/) [slash](moved/) [page](moved)\n');
  });

  test('a bare folder link from a carried page keeps naming the folder', () => {
    const { markdown } = applyRenameMap(
      '[bare](../moving) [up](../moving/) [page](../moved)\n',
      'moving/a',
      context,
      new Map(),
      folders,
    );

    expect(markdown).toBe('[bare](../moved/) [up](../moved/) [page](../moved)\n');
  });
});

test('a bare folder link keeps naming the folder when a page moved in the same rename takes its new name', () => {
  const renames = new Map([
    ['other/y', 'folders/y'],
    ['folders/x/a', 'folders/y/a'],
  ]);
  const context = createWikiRenameContext(new Set(['other/y', 'folders/x/a', 'hub']), renames);
  const folders = folderLinkDestinations(
    new Map([['folders/x', 'folders/y']]),
    renames.keys(),
    context,
  );

  const { markdown } = applyRenameMap('[x](folders/x)\n', 'hub', context, new Map(), folders);

  expect(markdown).toBe('[x](folders/y/)\n');
});
