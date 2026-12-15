import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import type { Brain } from '@/lib/brain-paths';
import { hashFromDocPath } from '@/lib/doc-hash';
import {
  buildDocPathResolver,
  isPagePathHref,
  remarkDocPathLinks,
  setDocPathResolver,
} from './doc-path-links';

const workspace: Brain = {
  contentDir: '/Users/abraham/repo/public/openknowledge',
  pathSeparator: '/',
};

const windowsWorkspace: Brain = {
  contentDir: 'C:\\Users\\abraham\\repo\\public\\openknowledge',
  pathSeparator: '\\',
};

function listedDocs(...paths: string[]) {
  return documentIndexOf(
    new Map(paths.map((path) => [path.replace(/\.mdx?$/, ''), storedDocumentPath(path)])),
    true,
  );
}

describe('buildDocPathResolver', () => {
  test('null when the workspace is unknown', () => {
    expect(
      buildDocPathResolver({ workspace: null, documentIndex: listedDocs('reports/foo/REPORT.md') }),
    ).toBeNull();
  });

  test('null when the page set is empty (page list not authoritative yet)', () => {
    expect(buildDocPathResolver({ workspace, documentIndex: listedDocs() })).toBeNull();
  });

  test('try 1: absolute path with contentDir prefix resolves to docName', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve).not.toBeNull();
    expect(resolve?.('/Users/abraham/repo/public/openknowledge/reports/foo/REPORT.md')).toBe(
      'reports/foo/REPORT.md',
    );
  });

  test('try 2: repo-root-relative path composes onto contentDir', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('public/openknowledge/reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('try 3a: bare-tail path resolves via exact match against the page set', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('.mdx path resolves via exact match — Fumadocs trees are common under docs/', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('docs/intro.mdx'),
    });
    expect(resolve?.('docs/intro.mdx')).toBe('docs/intro.mdx');
  });

  test('a path resolves to the listed file it names, even beside a same-stem sibling', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: documentIndexOf(
        new Map([
          ['foo', storedDocumentPath('foo.md')],
          ['foo.mdx', storedDocumentPath('foo.mdx')],
        ]),
        true,
      ),
    });
    expect(resolve?.('foo.md')).toBe('foo.md');
    expect(resolve?.('foo.mdx')).toBe('foo.mdx');
  });

  test('try 3b: suffix-match resolves an in-subtree tail', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('some/deep/place/notes.md', 'reports/foo/REPORT.md'),
    });
    expect(resolve?.('place/notes.md')).toBe('some/deep/place/notes.md');
  });

  test('try 3 rejects ambiguous suffix matches — two candidates → no link', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('a/foo/README.md', 'b/foo/README.md'),
    });
    expect(resolve?.('foo/README.md')).toBeNull();
    expect(resolve?.('README.md')).toBeNull();
  });

  test('missing doc → null even when the path parses cleanly', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('reports/foo/DOES-NOT-EXIST.md')).toBeNull();
    expect(
      resolve?.('/Users/abraham/repo/public/openknowledge/reports/foo/DOES-NOT-EXIST.md'),
    ).toBeNull();
  });

  test('non-markdown paths never link — the editor cannot open them', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('reports/foo/REPORT.ts')).toBeNull();
    expect(resolve?.('reports/foo/REPORT.txt')).toBeNull();
    expect(resolve?.('reports/foo/README')).toBeNull();
  });

  test('a leading @ is stripped before resolution — agents mention paths that way', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('@reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('trailing #anchor is stripped before resolution', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('reports/foo/REPORT.md#somewhere')).toBe('reports/foo/REPORT.md');
  });

  test('a leading ./ is dropped — the form the project skill tells agents to write', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('./reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('./REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('././reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('a ../ path resolves by its tail, the way agents link pages from the one they edited', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('../reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('../../foo/REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('a ../ path whose tail two pages share stays unresolved', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('a/people/andrew.md', 'b/people/andrew.md'),
    });
    expect(resolve?.('../people/andrew.md')).toBeNull();
  });

  test('a /-rooted path means the content root, as in the editor, and must match a doc exactly', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('/reports/foo/REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('/REPORT.md')).toBeNull();
  });

  test('a /-rooted path follows the editor resolver for dot segments and //, but chat still needs a markdown extension', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('/reports/foo/./REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('//reports/foo/REPORT.md')).toBeNull();
    expect(resolve?.('/reports/foo/REPORT')).toBeNull();
  });

  test('a /-rooted token without a markdown extension never links, even when a page has that name', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('settings.md', 'docs.md'),
    });
    expect(resolve?.('/settings')).toBeNull();
    expect(resolve?.('/settings?tab=1')).toBeNull();
    expect(resolve?.('/docs/')).toBeNull();
    expect(resolve?.('/settings.md')).toBe('settings.md');
  });

  test('a /-rooted path arrives already decoded, so a literal % in a doc name still matches', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('notes/a%20b.md'),
    });
    expect(resolve?.('/notes/a%20b.md')).toBe('notes/a%20b.md');
  });

  test('a leading .\\ is dropped under a Windows workspace too', () => {
    const resolve = buildDocPathResolver({
      workspace: windowsWorkspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('.\\public\\openknowledge\\reports\\foo\\REPORT.md')).toBe(
      'reports/foo/REPORT.md',
    );
  });

  test('a relative path with Windows separators resolves by its tail, as its / form does', () => {
    const resolve = buildDocPathResolver({
      workspace: windowsWorkspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(resolve?.('..\\reports\\foo\\REPORT.md')).toBe('reports/foo/REPORT.md');
    expect(resolve?.('.\\reports\\foo\\REPORT.md')).toBe('reports/foo/REPORT.md');
  });

  test('dot-segment paths link when they are in the tracked page set (.changeset/, .github/, …)', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('.changeset/some-fix.md', '.github/CONTRIBUTING.md'),
    });
    expect(resolve?.('.changeset/some-fix.md')).toBe('.changeset/some-fix.md');
    expect(resolve?.('@.changeset/some-fix.md')).toBe('.changeset/some-fix.md');
    expect(resolve?.('.github/CONTRIBUTING.md')).toBe('.github/CONTRIBUTING.md');
  });

  test('Windows-style separators normalize to forward slashes', () => {
    const resolve = buildDocPathResolver({
      workspace: windowsWorkspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    expect(
      resolve?.('C:\\Users\\abraham\\repo\\public\\openknowledge\\reports\\foo\\REPORT.md'),
    ).toBe('reports/foo/REPORT.md');
  });
});

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  title?: string | null;
  children?: MdastNode[];
}

function makeTree(children: MdastNode[]): MdastNode {
  return { type: 'root', children };
}

describe('an .html page in a reply', () => {
  test('resolves to its document, whose name keeps the extension', () => {
    const resolve = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('report.html', 'reports/index.htm', 'notes.md'),
    });

    expect(resolve?.('report.html')).toBe('report.html');
    expect(resolve?.('./report.html')).toBe('report.html');
    expect(resolve?.('/report.html')).toBe('report.html');
    expect(resolve?.('index.htm')).toBe('reports/index.htm');
    expect(resolve?.('/Users/abraham/repo/public/openknowledge/reports/index.htm')).toBe(
      'reports/index.htm',
    );
    expect(resolve?.('public/openknowledge/report.html')).toBe('report.html');
    expect(resolve?.('missing.html')).toBeNull();
    expect(resolve?.('notes.html')).toBeNull();
    expect(resolve?.('notes.md')).toBe('notes.md');
  });

  test('resolves from an absolute Windows path', () => {
    const resolve = buildDocPathResolver({
      workspace: windowsWorkspace,
      documentIndex: listedDocs('reports/index.html'),
    });

    expect(resolve?.('C:\\Users\\abraham\\repo\\public\\openknowledge\\reports\\index.html')).toBe(
      'reports/index.html',
    );
  });

  test('named in text or linked to, opens the page in the app', () => {
    setDocPathResolver(
      buildDocPathResolver({ workspace, documentIndex: listedDocs('report.html') }),
    );
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'I wrote report.html for you, see ' },
          { type: 'link', url: 'report.html', children: [{ type: 'text', value: 'the report' }] },
          { type: 'text', value: ' or ' },
          { type: 'link', url: './report.html', children: [{ type: 'text', value: 'this' }] },
        ],
      },
    ]);

    remarkDocPathLinks()()(tree);

    const links = (tree.children?.[0]?.children ?? []).filter((node) => node.type === 'link');
    expect(links.map((link) => link.url)).toEqual([
      '#/report.html',
      '#/report.html',
      '#/report.html',
    ]);
  });

  test('a root-relative path to it is a page path, so the chat never links its raw address', () => {
    expect(isPagePathHref('/report.html')).toBe(true);
    expect(isPagePathHref('/reports/index.htm#top')).toBe(true);
    expect(isPagePathHref('/notes.md')).toBe(true);
    expect(isPagePathHref('/image.png')).toBe(false);
    expect(isPagePathHref('report.html')).toBe(false);
  });
});

describe('remarkDocPathLinks', () => {
  const resolve = buildDocPathResolver({
    workspace,
    documentIndex: listedDocs('reports/foo/REPORT.md'),
  });

  test('null resolver is a no-op — no walk, no allocations', () => {
    const tree = makeTree([
      { type: 'paragraph', children: [{ type: 'text', value: 'see reports/foo/REPORT.md ok' }] },
    ]);
    setDocPathResolver(null);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children?.[0]).toEqual({
      type: 'text',
      value: 'see reports/foo/REPORT.md ok',
    });
  });

  test('a leading @ in a text node is matched and linked — the visible link text keeps the @', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'see @reports/foo/REPORT.md for details' }],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(3);
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: '#/reports/foo/REPORT.md',
      children: [{ type: 'text', value: '@reports/foo/REPORT.md' }],
    });
  });

  test('splits a text node around a matched .mdx path — three code paths handle mdx (regex, stripMarkdownExt, plugin walk)', () => {
    const resolveForMdx = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('docs/intro.mdx'),
    });
    setDocPathResolver(resolveForMdx);
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'edited docs/intro.mdx successfully' }],
      },
    ]);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(3);
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: '#/docs/intro.mdx',
      children: [{ type: 'text', value: 'docs/intro.mdx' }],
    });
  });

  test('splits a text node around a matched path and wraps it in a link', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'Written to reports/foo/REPORT.md (458 lines)' }],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(3);
    expect(kids[0]).toEqual({ type: 'text', value: 'Written to ' });
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: '#/reports/foo/REPORT.md',
      children: [{ type: 'text', value: 'reports/foo/REPORT.md' }],
    });
    expect(kids[2]).toEqual({ type: 'text', value: ' (458 lines)' });
  });

  test('wraps a whole-value inlineCode path in a link so backticked paths click through', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'see ' },
          { type: 'inlineCode', value: 'reports/foo/REPORT.md' },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(2);
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: '#/reports/foo/REPORT.md',
      children: [{ type: 'inlineCode', value: 'reports/foo/REPORT.md' }],
    });
  });

  test('leaves inlineCode alone when its value does not resolve', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'inlineCode', value: 'const x = 1;' }],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children?.[0]).toEqual({
      type: 'inlineCode',
      value: 'const x = 1;',
    });
  });

  test('leaves existing links alone — no double-wrap, no linking inside', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            url: 'https://example.com',
            children: [{ type: 'text', value: 'reports/foo/REPORT.md' }],
          },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(1);
    expect(kids[0]?.url).toBe('https://example.com');
    expect(kids[0]?.children?.[0]).toEqual({
      type: 'text',
      value: 'reports/foo/REPORT.md',
    });
  });

  test('ambiguous paths stay plain text — the resolver returned null', () => {
    const ambiguous = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('a/foo/README.md', 'b/foo/README.md'),
    });
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'see foo/README.md for details' }],
      },
    ]);
    setDocPathResolver(ambiguous);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children).toEqual([
      { type: 'text', value: 'see foo/README.md for details' },
    ]);
  });

  test('half-arrived path mid-stream (no extension yet) does not match', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'writing to reports/foo/REPOR' }],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children).toEqual([
      { type: 'text', value: 'writing to reports/foo/REPOR' },
    ]);
  });

  test('handles multiple matches in a single text node', () => {
    const resolveMany = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('a/one.md', 'b/two.md'),
    });
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'text', value: 'moved a/one.md into b/two.md' }],
      },
    ]);
    setDocPathResolver(resolveMany);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids).toHaveLength(4);
    expect(kids[0]).toEqual({ type: 'text', value: 'moved ' });
    expect(kids[1]?.url).toBe('#/a/one.md');
    expect(kids[2]).toEqual({ type: 'text', value: ' into ' });
    expect(kids[3]?.url).toBe('#/b/two.md');
  });

  test('a link the agent wrote to a doc path becomes an in-app link, text untouched', () => {
    for (const href of [
      'public/openknowledge/reports/foo/REPORT.md',
      '/Users/abraham/repo/public/openknowledge/reports/foo/REPORT.md',
      'file:///Users/abraham/repo/public/openknowledge/reports/foo/REPORT.md',
      'public/openknowledge/reports/foo/REPORT%2Emd',
    ]) {
      const tree = makeTree([
        {
          type: 'paragraph',
          children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'REPORT.md' }] }],
        },
      ]);
      setDocPathResolver(resolve);
      remarkDocPathLinks()()(tree);
      const link = tree.children?.[0]?.children?.[0];
      expect(link?.url, href).toBe('#/reports/foo/REPORT.md');
      expect(link?.children?.[0]).toEqual({ type: 'text', value: 'REPORT.md' });
    }
  });

  test('a link to a doc that is not in the workspace is left exactly as written', () => {
    for (const href of [
      'public/openknowledge/reports/nope/REPORT.md',
      'mailto:someone@example.com',
      'javascript:alert(1)',
      'javascript%3Aalert(1)',
      '//example.com/reports/foo/REPORT.md',
      '#/already/in-app',
    ]) {
      const tree = makeTree([
        {
          type: 'paragraph',
          children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'x' }] }],
        },
      ]);
      setDocPathResolver(resolve);
      remarkDocPathLinks()()(tree);
      expect(tree.children?.[0]?.children?.[0]?.url, href).toBe(href);
    }
  });

  test('a scheme-shaped href never resolves, encoded or not, even when a page would match it', () => {
    const resolveOdd = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('myapp:reports/foo/REPORT.md'),
    });
    for (const href of ['myapp:reports/foo/REPORT.md', 'myapp%3Areports/foo/REPORT.md']) {
      const tree = makeTree([
        {
          type: 'paragraph',
          children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'x' }] }],
        },
      ]);
      setDocPathResolver(resolveOdd);
      remarkDocPathLinks()()(tree);
      expect(tree.children?.[0]?.children?.[0]?.url, href).toBe(href);
    }
  });

  test('a link fragment rides along onto the in-app route', () => {
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['reports/foo/REPORT.md#findings', '#/reports/foo/REPORT.md#findings'],
      [
        'public/openknowledge/reports/foo/REPORT.md#root-cause',
        '#/reports/foo/REPORT.md#root-cause',
      ],
      ['reports/foo/REPORT.md#', '#/reports/foo/REPORT.md'],
    ];
    for (const [href, expected] of cases) {
      const tree = makeTree([
        {
          type: 'paragraph',
          children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'x' }] }],
        },
      ]);
      setDocPathResolver(resolve);
      remarkDocPathLinks()()(tree);
      expect(tree.children?.[0]?.children?.[0]?.url, href).toBe(expected);
    }
  });

  test('a section link written as ./path.md#slug, the form the project skill prescribes, becomes the in-app route', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            url: './reports/foo/REPORT.md#findings',
            children: [{ type: 'text', value: 'Findings' }],
          },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children?.[0]?.url).toBe('#/reports/foo/REPORT.md#findings');
  });

  test('a markdown link to an encoded heading opens that heading, decoded once', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            url: './reports/foo/REPORT.md#my%20heading',
            children: [{ type: 'text', value: 'Heading' }],
          },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children?.[0]?.url).toBe('#/reports/foo/REPORT.md#my%20heading');
  });

  test('a section link written as /path.md#slug, the content-root form the skill also allows, becomes the in-app route', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          {
            type: 'link',
            url: '/reports/foo/REPORT.md#findings',
            children: [{ type: 'text', value: 'Findings' }],
          },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[0]?.children?.[0]?.url).toBe('#/reports/foo/REPORT.md#findings');
  });

  test('a /-rooted web route in agent prose stays as written, as inline code and as a link', () => {
    const routes = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('settings.md', 'docs.md'),
    });
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          { type: 'inlineCode', value: '/settings' },
          { type: 'text', value: ' and ' },
          { type: 'link', url: '/settings', children: [{ type: 'text', value: 'Settings' }] },
        ],
      },
    ]);
    setDocPathResolver(routes);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids[0]?.type).toBe('inlineCode');
    expect(kids[2]?.url).toBe('/settings');
  });

  test('a fragment on a backticked or prose path rides along too', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: 'see reports/foo/REPORT.md#findings and ' },
          { type: 'inlineCode', value: 'reports/foo/REPORT.md#root-cause' },
          { type: 'text', value: ' or reports/foo/REPORT.md# alone' },
        ],
      },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids.map((k) => k.type)).toEqual([
      'text',
      'link',
      'text',
      'link',
      'text',
      'link',
      'text',
    ]);
    expect(kids[1]?.url).toBe('#/reports/foo/REPORT.md#findings');
    expect(kids[1]?.children?.[0]).toEqual({
      type: 'text',
      value: 'reports/foo/REPORT.md#findings',
    });
    expect(kids[3]?.url).toBe('#/reports/foo/REPORT.md#root-cause');
    expect(kids[3]?.children?.[0]?.type).toBe('inlineCode');
    expect(kids[5]?.url).toBe('#/reports/foo/REPORT.md');
    expect(kids[6]).toEqual({ type: 'text', value: '# alone' });
  });

  test('a Windows path in a link reaches the resolver instead of reading as a scheme', () => {
    const resolveWindows = buildDocPathResolver({
      workspace: windowsWorkspace,
      documentIndex: listedDocs('reports/foo/REPORT.md'),
    });
    for (const href of [
      'C:\\Users\\abraham\\repo\\public\\openknowledge\\reports\\foo\\REPORT.md',
      'file:///C:/Users/abraham/repo/public/openknowledge/reports/foo/REPORT.md',
    ]) {
      const tree = makeTree([
        {
          type: 'paragraph',
          children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'x' }] }],
        },
      ]);
      setDocPathResolver(resolveWindows);
      remarkDocPathLinks()()(tree);
      expect(tree.children?.[0]?.children?.[0]?.url, href).toBe('#/reports/foo/REPORT.md');
    }
  });

  test('a reference-style link resolves through its definition', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'linkReference', children: [{ type: 'text', value: 'the report' }] }],
      },
      { type: 'definition', url: 'public/openknowledge/reports/foo/REPORT.md', title: null },
    ]);
    setDocPathResolver(resolve);
    remarkDocPathLinks()()(tree);
    expect(tree.children?.[1]?.url).toBe('#/reports/foo/REPORT.md');
    expect(tree.children?.[0]?.children?.[0]?.type).toBe('linkReference');
  });

  test('a malformed percent-escape is taken literally, and later links still resolve', () => {
    const resolveLiteral = buildDocPathResolver({
      workspace,
      documentIndex: listedDocs('reports/100%/REPORT.md', 'reports/foo/REPORT.md'),
    });
    const link = (url: string): MdastNode => ({
      type: 'link',
      url,
      children: [{ type: 'text', value: 'x' }],
    });
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [
          link('reports/100%/REPORT.md'),
          link('reports/foo%zz/REPORT.md'),
          link('reports/foo/REPORT.md'),
        ],
      },
    ]);
    setDocPathResolver(resolveLiteral);
    remarkDocPathLinks()()(tree);
    const kids = tree.children?.[0]?.children ?? [];
    expect(kids[0]?.url).toBe('#/reports/100%25/REPORT.md');
    expect(kids[1]?.url).toBe('reports/foo%zz/REPORT.md');
    expect(kids[2]?.url).toBe('#/reports/foo/REPORT.md');
  });
});

describe('remarkDocPathLinks — paths in any script', () => {
  const resolveUnicode = buildDocPathResolver({
    workspace,
    documentIndex: listedDocs('notes/会議.md', 'docs/日報.md', 'café.md', 'notes/plain.md'),
  });

  function linkify(value: string): MdastNode[] {
    const tree = makeTree([{ type: 'paragraph', children: [{ type: 'text', value }] }]);
    setDocPathResolver(resolveUnicode);
    remarkDocPathLinks()()(tree);
    return tree.children?.[0]?.children ?? [];
  }

  test('links a path whose segments are not ASCII', () => {
    const kids = linkify('Updated notes/会議.md just now');
    expect(kids).toHaveLength(3);
    expect(kids[0]).toEqual({ type: 'text', value: 'Updated ' });
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: hashFromDocPath(storedDocumentPath('notes/会議.md')),
      children: [{ type: 'text', value: 'notes/会議.md' }],
    });
    expect(kids[2]).toEqual({ type: 'text', value: ' just now' });
  });

  test('keeps a non-ASCII heading anchor on the link', () => {
    const kids = linkify('See docs/日報.md#概要 for the summary');
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: hashFromDocPath(storedDocumentPath('docs/日報.md'), '概要'),
      children: [{ type: 'text', value: 'docs/日報.md#概要' }],
    });
  });

  test('links an accented file name', () => {
    const kids = linkify('Wrote café.md.');
    expect(kids[1]).toMatchObject({
      type: 'link',
      url: hashFromDocPath(storedDocumentPath('café.md')),
      children: [{ type: 'text', value: 'café.md' }],
    });
  });

  test('does not link a path glued to a following letter', () => {
    expect(linkify('notes/plain.mdé')).toEqual([{ type: 'text', value: 'notes/plain.mdé' }]);
    expect(linkify('xnotes/会議.md')).toEqual([{ type: 'text', value: 'xnotes/会議.md' }]);
  });
});

describe('remarkDocPathLinks with a confirmed Cloud listing', () => {
  const listing = {
    byFilename: new Map([
      ['Guide/Day One.md', storedDocumentPath('Guide/Day One.md')],
      ['Notes:2026.md', storedDocumentPath('Notes:2026.md')],
      ['Guide/Examples.mdx', storedDocumentPath('Guide/Examples.mdx')],
      ['example.com/Guide/Day One.md', storedDocumentPath('example.com/Guide/Day One.md')],
    ]),
    revision: 1,
  };

  function linkUrl(href: string): string | undefined {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'link', url: href, children: [{ type: 'text', value: 'x' }] }],
      },
    ]);
    setDocPathResolver(null);
    remarkDocPathLinks()(listing)(tree);
    return tree.children?.[0]?.children?.[0]?.url;
  }

  test('the brain-root spellings the app writes open the listed page at its heading', () => {
    expect(linkUrl('./Guide/Day%20One.md#plan')).toBe(
      hashFromDocPath(storedDocumentPath('Guide/Day One.md'), 'plan'),
    );
    expect(linkUrl('/Guide/Day%20One.md#plan')).toBe(
      hashFromDocPath(storedDocumentPath('Guide/Day One.md'), 'plan'),
    );
  });

  test('a listed filename containing an encoded colon opens its page', () => {
    expect(linkUrl('Notes%3A2026.md')).toBe(hashFromDocPath(storedDocumentPath('Notes:2026.md')));
  });

  test('a reference-style destination resolves through its definition', () => {
    const tree = makeTree([
      {
        type: 'paragraph',
        children: [{ type: 'linkReference', children: [{ type: 'text', value: 'Day One' }] }],
      },
      { type: 'definition', url: 'Guide/Day%20One.md', title: null },
    ]);
    setDocPathResolver(null);
    remarkDocPathLinks()(listing)(tree);
    expect(tree.children?.[1]?.url).toBe(hashFromDocPath(storedDocumentPath('Guide/Day One.md')));
  });

  test('a parent hop, a protocol-relative URL and an incomplete filename stay as written', () => {
    for (const href of [
      '../Guide/Day%20One.md',
      '//example.com/Guide/Day%20One.md',
      'Examples.mdx',
      'Day%20One.md',
    ]) {
      expect(linkUrl(href), href).toBe(href);
    }
  });
});
