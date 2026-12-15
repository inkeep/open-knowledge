import {
  getWikiLinkText,
  resolveSkillBundleWikiTarget,
  resolveWikiLinkTargetDocName,
  skillLiveDocName,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { applyRenameMap } from './apply-managed-rename.ts';
import { matchWikiLinks } from './link-syntax.ts';
import { createWikiRenameContext, rewriteWikiLinksForRenameMap } from './managed-rename-rewrite.ts';

function rewrite(
  content: string,
  pages: string[],
  renames: [string, string][],
  source = 'source.md',
) {
  const context = createWikiRenameContext(pages, new Map(renames));
  const result = applyRenameMap(content, source, context);
  const beforeLinks = content.split('\n').flatMap(matchWikiLinks);
  const afterLinks = result.markdown.split('\n').flatMap(matchWikiLinks);
  expect(afterLinks).toHaveLength(beforeLinks.length);
  for (const [i, before] of beforeLinks.entries()) {
    const original = resolveWikiLinkTargetDocName(
      resolveSkillBundleWikiTarget(before.target, source) ?? before.target,
      context.before,
    );
    const after = afterLinks[i];
    expect(getWikiLinkText(after)).toBe(getWikiLinkText(before));
    expect(after.anchor).toBe(before.anchor);
    if (original !== undefined) {
      expect(
        resolveWikiLinkTargetDocName(
          resolveSkillBundleWikiTarget(after.target, context.renames.get(source) ?? source) ??
            after.target,
          context.after,
        ),
      ).toBe(context.renames.get(original) ?? original);
    }
  }
  return result;
}

describe('managed rename preserves resolved wiki identity', () => {
  test('preserves the same slug-collision winner for reversed inventories', () => {
    for (const pages of [
      ['source.md', 'a/b.md', 'a-b.md'],
      ['a-b.md', 'a/b.md', 'source.md'],
    ]) {
      expect(rewrite('[[A B]]', pages, [['a-b.md', 'archive/winner.md']])).toEqual({
        markdown: '[[archive/winner|A B]]',
        rewrites: 1,
      });
    }
  });

  test('qualifies a moved target when its old basename would resolve to another document', () => {
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', 'notes/beta.md', 'zzz/beta.md'],
        [['notes/beta.md', 'archive/beta-old.md']],
      ),
    ).toEqual({ markdown: '[[archive/beta-old|beta]]', rewrites: 1 });
  });

  test('qualifies an unmoved target when a new path would steal its basename winner', () => {
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', 'm/beta.md', 'notes/beta.md'],
        [['notes/beta.md', 'archive/beta.md']],
      ),
    ).toEqual({ markdown: '[[m/beta|beta]]', rewrites: 1 });
  });

  test('keeps bytes for basename-preserving moves and unaffected documents', () => {
    const body = '  [[ beta # intro | Alias ]]\r\n[[BETA.mdx]]\r\n[[unresolved]]';
    expect(
      rewrite(body, ['source.md', 'notes/beta.md'], [['notes/beta.md', 'archive/beta.md']]),
    ).toEqual({
      markdown: body,
      rewrites: 0,
    });
    expect(
      rewrite('No links\n', ['source.md', 'notes/beta.md'], [['notes/beta.md', 'archive/beta.md']]),
    ).toEqual({ markdown: 'No links\n', rewrites: 0 });
  });

  test('preserves alias and heading bytes and adds a display alias only when absent', () => {
    expect(
      rewrite(
        '[[BETA# Intro | Display ]] [[beta#install]]',
        ['source.md', 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ),
    ).toEqual({
      markdown: '[[archive/new# Intro | Display ]] [[archive/new#install|beta#install]]',
      rewrites: 2,
    });
  });

  test('keeps the authored suffix as the full path and drops to it when the bare spelling resolves elsewhere', () => {
    expect(
      rewrite(
        '[[notes/beta.md]]',
        ['source.md', 'notes/beta.md', 'archive/beta.md.md'],
        [['notes/beta.md', 'archive/beta.md']],
      ),
    ).toEqual({ markdown: '[[archive/beta.md|notes/beta.md]]', rewrites: 1 });
    expect(
      rewrite(
        '[[notes/beta.mdx|Beta]]',
        ['source.md', 'notes/beta.mdx'],
        [['notes/beta.mdx', 'archive/new.mdx']],
      ),
    ).toEqual({ markdown: '[[archive/new.mdx|Beta]]', rewrites: 1 });
    expect(
      rewrite(
        '[[notes/beta]]',
        ['source.md', 'notes/beta.mdx', 'archive/beta.md'],
        [['notes/beta.mdx', 'archive/beta.mdx']],
      ),
    ).toEqual({ markdown: '[[archive/beta.mdx|notes/beta]]', rewrites: 1 });
  });

  test('uses complete pre/post batch snapshots through swaps and moved sources', () => {
    expect(
      rewrite(
        '[[a]] [[b]] [a](/notes/a.md) [b](/notes/b.md)',
        ['source.md', 'notes/a.md', 'notes/b.md'],
        [
          ['notes/a.md', 'notes/b.md'],
          ['notes/b.md', 'notes/a.md'],
        ],
      ),
    ).toEqual({
      markdown: '[[notes/b|a]] [[notes/a|b]] [a](/notes/b.md) [b](/notes/a.md)',
      rewrites: 4,
    });
    expect(
      rewrite(
        '[[beta]] [Beta](./beta.md)',
        ['notes/source.md', 'notes/beta.md'],
        [
          ['notes/source.md', 'archive/source.md'],
          ['notes/beta.md', 'archive/beta.md'],
        ],
        'notes/source.md',
      ),
    ).toEqual({ markdown: '[[beta]] [Beta](./beta.md)', rewrites: 0 });
  });

  test('ordinary fuzzy links ignore global skills while explicit and brain skill targets stay supported', () => {
    const global = skillLiveDocName('global', 'demo');
    const reference = `${global}/references/beta`;
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', reference, 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ).markdown,
    ).toBe('[[archive/new|beta]]');
    expect(
      rewrite(
        `[[${global}]]`,
        ['source.md', global, 'notes/beta.md'],
        [['notes/beta.md', 'archive/new.md']],
      ).rewrites,
    ).toBe(0);
    const skill = '.agents/skills/demo/references/beta.md';
    expect(
      rewrite(
        '[[beta]]',
        ['source.md', skill],
        [[skill, '.agents/skills/renamed/references/new.md']],
      ).markdown,
    ).toBe('[[.agents/skills/renamed/references/new|beta]]');
  });

  test.each(['SKILL.md', 'references/nested/guide.md'])(
    'rewrites a bundle-relative internal target from %s',
    (sourcePath) => {
      const bundle = '.agents/skills/demo';
      const source = `${bundle}/${sourcePath}`;
      const target = `${bundle}/references/beta.md`;
      expect(
        rewrite(
          '[[references/beta.md#intro| Beta ]]',
          [source, target, '.agents/skills/other/references/beta.md'],
          [[target, `${bundle}/references/renamed.md`]],
          source,
        ),
      ).toEqual({
        markdown: '[[.agents/skills/demo/references/renamed.md#intro| Beta ]]',
        rewrites: 1,
      });
    },
  );

  test('moving an entire bundle preserves relative wiki bytes from the skill and nested references', () => {
    const bundle = '.agents/skills/demo';
    const pages = [
      `${bundle}/SKILL.md`,
      `${bundle}/references/nested/guide.md`,
      `${bundle}/references/beta.md`,
    ];
    const renames: [string, string][] = pages.map((page) => [
      page,
      page.replace('/demo/', '/renamed/'),
    ]);
    const body = '  [[ references/beta.md# intro | Beta ]]\r\n[[references/beta]]\r\n';
    for (const source of pages.slice(0, 2)) {
      expect(rewrite(body, pages, renames, source)).toEqual({ markdown: body, rewrites: 0 });
    }
  });

  test('fenced code, inline code and escaped links stay byte identical', () => {
    const content = '```md\n[[beta]]\n```\n`[[beta]]` \\[[beta]]';
    const context = createWikiRenameContext(
      ['source.md', 'notes/beta.md'],
      new Map([['notes/beta.md', 'archive/new.md']]),
    );
    expect(rewriteWikiLinksForRenameMap(content, 'source.md', context)).toEqual({
      markdown: content,
      rewrites: 0,
    });
  });
});
