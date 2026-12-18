import { describe, expect, test } from 'vitest';
import { linkIndexKeys, linkIndexKeysFor } from './link-index.ts';
import { createWikiRenameContext } from './managed-rename-rewrite.ts';
import { referenceRewriter } from './services/store-rename-references.ts';

const REFERRER = 'ref/page.md';
const PAGE = { from: 'guides/cafe-notes.md', to: 'handbook/journal.md' };
const DOCS = [REFERRER, PAGE.from, 'guides/index.md', 'roadmap.md', 'ideas:2024.md'];

const ASSETS = {
  logo: 'guides/img/logo.png',
  intro: 'guides/media/intro.mp4',
  poster: 'guides/media/poster.jpg',
  clip: 'guides/media/clip.mp3',
  guide: 'guides/files/guide.pdf',
  sheet: 'guides/files/sheet.csv',
  drawing: 'guides/draw.excalidraw',
} as const;

interface Rename {
  readonly pages: ReadonlyMap<string, string>;
  readonly assets: ReadonlyMap<string, string>;
}

const renamePage: Rename = { pages: new Map([[PAGE.from, PAGE.to]]), assets: new Map() };

function moveAsset(path: string): Rename {
  return { pages: new Map(), assets: new Map([[path, `brand/${path.split('/').at(-1)}`]]) };
}

function moveReferrerWith(asset: string): Rename {
  return { ...moveAsset(asset), pages: new Map([[REFERRER, 'other/deep/page.md']]) };
}

function rewrite(markdown: string, rename: Rename): string {
  const context = createWikiRenameContext(new Set(DOCS), rename.pages);
  const renamedAssets = [...rename.assets].map(([fromPath, toPath]) => ({ fromPath, toPath }));
  const next = rename.pages.get(REFERRER) ?? REFERRER;
  return referenceRewriter(
    context,
    renamedAssets,
    [],
    [...Object.values(ASSETS), ...rename.assets.keys()],
  )(markdown, REFERRER, next).markdown;
}

function renameKeys(rename: Rename): Set<string> {
  const keys = new Set<string>();
  for (const [from, to] of [...rename.pages, ...rename.assets])
    for (const name of [from, to]) for (const key of linkIndexKeysFor(name)) keys.add(key);
  keys.delete('');
  return keys;
}

function isRenameCandidate(markdown: string, rename: Rename): boolean {
  const pageKeys = linkIndexKeys(markdown);
  if (rename.pages.has(REFERRER)) return pageKeys.size > 0;
  const keys = renameKeys(rename);
  return [...pageKeys].some((key) => keys.has(key));
}

interface Case {
  readonly form: string;
  readonly markdown: string;
  readonly rename: Rename;
}

const REFERENCES: readonly Case[] = [
  { form: 'a wiki link', markdown: 'see [[guides/cafe-notes]]', rename: renamePage },
  { form: 'a wiki link by basename', markdown: 'see [[cafe-notes|notes]]', rename: renamePage },
  {
    form: 'a relative markdown link',
    markdown: '[n](../guides/cafe-notes.md)',
    rename: renamePage,
  },
  { form: 'a root markdown link', markdown: '[n](/guides/cafe-notes.md#top)', rename: renamePage },
  {
    form: 'a markdown link in an html comment',
    markdown: '<!-- [n](../guides/cafe-notes.md) -->',
    rename: renamePage,
  },
  {
    form: 'a markdown link in a mid-line html comment',
    markdown: 'see <!-- [n](/guides/cafe-notes.md) --> ok',
    rename: renamePage,
  },
  {
    form: 'a markdown link in an html comment left open',
    markdown: 'see <!-- [n](/guides/cafe-notes.md)',
    rename: renamePage,
  },
  {
    form: 'a wiki link in an html comment',
    markdown: '<!-- [[guides/cafe-notes]] -->',
    rename: renamePage,
  },
  {
    form: 'a Mirror src',
    markdown: '<Mirror src="guides/cafe-notes" anchor="a" />',
    rename: renamePage,
  },
  {
    form: 'a Mirror src naming a page whose name has a colon',
    markdown: '<Mirror src="ideas:2024" />',
    rename: { pages: new Map([['ideas:2024.md', 'ideas/y2024.md']]), assets: new Map() },
  },
  {
    form: 'a wiki embed of an asset',
    markdown: '![[guides/img/logo.png]]',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a markdown image',
    markdown: '![l](/guides/img/logo.png)',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a markdown link to an asset',
    markdown: '[g](../guides/files/guide.pdf)',
    rename: moveAsset(ASSETS.guide),
  },
  {
    form: 'an html img',
    markdown: '<img src="/guides/img/logo.png" />',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a video src',
    markdown: '<video src="/guides/media/intro.mp4" controls></video>',
    rename: moveAsset(ASSETS.intro),
  },
  {
    form: 'a video poster',
    markdown: '<video src="https://cdn.example.com/a.mp4" poster=/guides/media/poster.jpg />',
    rename: moveAsset(ASSETS.poster),
  },
  {
    form: 'an audio src',
    markdown: "<audio src='../guides/media/clip.mp3'></audio>",
    rename: moveAsset(ASSETS.clip),
  },
  {
    form: 'a Pdf src',
    markdown: '<Pdf src="../guides/files/guide.pdf" />',
    rename: moveAsset(ASSETS.guide),
  },
  {
    form: 'a File src',
    markdown: '<File src="/guides/files/sheet.csv" />',
    rename: moveAsset(ASSETS.sheet),
  },
  {
    form: 'an Excalidraw src',
    markdown: '<Excalidraw src="../guides/draw.excalidraw" />',
    rename: moveAsset(ASSETS.drawing),
  },
  {
    form: 'an anchor href to an asset',
    markdown: '<a href="/guides/files/guide.pdf">guide</a>',
    rename: moveAsset(ASSETS.guide),
  },
  {
    form: 'an invented component src',
    markdown: '<Foo src=“/guides/img/logo.png” />',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'an invented component href',
    markdown: '<Foo href="/guides/img/logo.png" label="logo" />',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a WikiEmbedFile src and target',
    markdown: '<WikiEmbedFile src="/guides/img/logo.png" target="logo.png" />',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a WikiEmbedFile target on a moved page',
    markdown: '<WikiEmbedFile src="https://cdn.example.com/x" target="/guides/img/logo.png" />',
    rename: moveReferrerWith(ASSETS.logo),
  },
  {
    form: 'a relative tag src on a moved page',
    markdown: '<Foo src="./local.png" />',
    rename: moveReferrerWith(ASSETS.logo),
  },
  {
    form: 'a cover',
    markdown: '---\ncover: guides/img/logo.png\n---\n\nbody',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a banner',
    markdown: "---\nbanner: '/guides/img/logo.png'\nbanner_y: 40\n---\n\nbody",
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a wiki cover',
    markdown: '---\ncover: "[[guides/img/logo.png]]"\n---\n\nbody',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a wiki embed of an asset in frontmatter',
    markdown: '---\nrelated: "![[/guides/img/logo.png]]"\n---\n\nbody',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a markdown link to an asset in frontmatter',
    markdown: '---\nrelated: "[g](/guides/files/guide.pdf)"\n---\n\nbody',
    rename: moveAsset(ASSETS.guide),
  },
  {
    form: 'a tag inside frontmatter',
    markdown: '---\nsummary: \'<img src="/guides/img/logo.png">\'\n---\n\nbody',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a wiki embed inside a tag attribute in frontmatter',
    markdown: '---\nsummary: \'<span title="![[/guides/img/logo.png]]">\'\n---\n\nbody',
    rename: moveAsset(ASSETS.logo),
  },
  {
    form: 'a tag in an indented code block',
    markdown: 'intro\n\n    <Foo src="/guides/img/logo.png" />',
    rename: moveAsset(ASSETS.logo),
  },
];

const fenced = (markdown: string) => `\`\`\`html\n${markdown}\n\`\`\``;

const CODE: readonly Case[] = REFERENCES.filter(
  ({ markdown }) => !markdown.startsWith('---'),
).flatMap(({ form, markdown, rename }) => [
  { form: `${form} in a code fence`, markdown: fenced(markdown), rename },
  { form: `${form} in a tilde fence`, markdown: `~~~~\n${markdown}\n~~~~`, rename },
  ...(markdown.includes('`') || markdown.includes('\n')
    ? []
    : [{ form: `${form} in inline code`, markdown: `\`${markdown}\``, rename }]),
]);

describe('the link index records every reference the rename rewriter rewrites', () => {
  test.each(REFERENCES)(
    '$form is rewritten and its page is a rename candidate',
    ({ markdown, rename }) => {
      expect(rewrite(markdown, rename)).not.toBe(markdown);
      expect(isRenameCandidate(markdown, rename)).toBe(true);
    },
  );

  test.each(CODE)('$form is neither rewritten nor a rename candidate', ({ markdown, rename }) => {
    expect(rewrite(markdown, rename)).toBe(markdown);
    expect(isRenameCandidate(markdown, rename)).toBe(false);
  });

  test('every page the rewriter changes in a generated corpus is a rename candidate', () => {
    const frontmatters = [
      '',
      ...REFERENCES.flatMap(({ markdown }) =>
        markdown.startsWith('---') ? [markdown.slice(0, markdown.indexOf('---', 3) + 4)] : [],
      ),
    ];
    const fragments = [
      ...REFERENCES.filter(({ markdown }) => !markdown.startsWith('---')).map(
        ({ markdown }) => markdown,
      ),
      '<b>',
      '</div>',
      '<!-- <img src="/guides/img/logo.png"> -->',
      '<!-- [n](../guides/cafe-notes.md) -->',
      '<!-- [n](/guides/cafe-notes.md)',
      '`<Foo src="/guides/img/logo.png" />`',
      '[r]: /guides/cafe-notes.md',
      '[x][r]',
      'prose',
    ];
    const prefixes = ['', '```', '~~~', '> ', '- ', '    ', '| a | b |', '# '];
    const fenceLines = ['```', '~~~', '`````', '    ```', '~~~~'];
    const renames = [...new Set(REFERENCES.map(({ rename }) => rename))];
    let seed = 2026;
    const pick = <T>(items: readonly T[]): T => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return items[seed % items.length] as T;
    };
    let rewritten = 0;
    for (let page = 0; page < 3000; page++) {
      const lines = [pick([1, 2, 3, 4, 5, 6])].flatMap((count) =>
        Array.from({ length: count }, () =>
          pick([true, false, false, false])
            ? pick(fenceLines)
            : `${pick(prefixes)}${pick(fragments)}${pick([' ', ''])}${pick(fragments)}`,
        ),
      );
      const markdown = `${pick(frontmatters)}${lines.join('\n')}`;
      const rename = pick(renames);
      if (rewrite(markdown, rename) === markdown) continue;
      rewritten++;
      expect(isRenameCandidate(markdown, rename), markdown).toBe(true);
    }
    expect(rewritten).toBeGreaterThan(1000);
  });

  test.each([
    { form: 'a wiki link', markdown: '---\nrelated: "[[guides/cafe-notes.md]]"\n---\n\nbody' },
    { form: 'a markdown link', markdown: '---\nrelated: "[n](guides/cafe-notes.md)"\n---\n\nbody' },
  ])(
    '$form to a page in frontmatter is neither rewritten nor a rename candidate',
    ({ markdown }) => {
      expect(rewrite(markdown, renamePage)).toBe(markdown);
      expect(isRenameCandidate(markdown, renamePage)).toBe(false);
    },
  );

  test.each([
    { form: 'a wiki link', markdown: '---\nlicense: "[[/guides/files/LICENSE]]"\n---\n\nbody' },
    {
      form: 'a markdown link',
      markdown: '---\nlicense: "[l](/guides/files/LICENSE)"\n---\n\nbody',
    },
  ])(
    '$form in frontmatter to an extensionless asset a folder rename carries is rewritten and a rename candidate',
    ({ markdown }) => {
      const folderRename: Rename = {
        pages: new Map([[PAGE.from, 'handbook/cafe-notes.md']]),
        assets: new Map([['guides/files/LICENSE', 'handbook/files/LICENSE']]),
      };
      expect(rewrite(markdown, folderRename)).not.toBe(markdown);
      expect(isRenameCandidate(markdown, folderRename)).toBe(true);
    },
  );

  test('an image tag is keyed by its basename without the extension', () => {
    expect(linkIndexKeys('<img src="/guides/img/logo.png" />')).toEqual(new Set(['logo']));
  });

  test('a tag reference is keyed by its attribute value', () => {
    expect(linkIndexKeys('<Mirror src="guides/cafe-notes" anchor="a" />')).toEqual(
      new Set(['notes']),
    );
  });

  test('a cover is keyed by its frontmatter value', () => {
    expect(linkIndexKeys('---\ncover: "[[guides/img/logo.png]]"\n---\n')).toEqual(
      new Set(['logo']),
    );
  });

  test('external and anchor-only tag targets record no keys', () => {
    expect(
      linkIndexKeys(
        '<a href="https://example.com/x.pdf">x</a> <Foo src="#top" /> <b> <Excalidraw src="https://example.com/board.excalidraw" />',
      ),
    ).toEqual(new Set());
  });
});
