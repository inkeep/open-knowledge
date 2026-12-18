import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveWikiLinkTargetPath } from '@inkeep/openknowledge-core';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import { buildBrainWikiLinkLookup } from '../../server/src/brain-wiki-link-lookup.ts';
import { matchWikiLinks } from '../../server/src/link-syntax.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

const cases: ReadonlyArray<{
  name: string;
  command: string;
  from: string;
  to: string;
  pages: Record<string, string>;
  expected: Record<string, string>;
  targets: Record<string, string[]>;
}> = [
  {
    name: 'moved target loses basename precedence',
    command: 'mkdir -p archive && mv notes/beta.mdx archive/beta-old.mdx',
    from: 'notes/beta',
    to: 'archive/beta-old',
    pages: { 'notes/beta': '# Beta\n', 'zzz/beta': '# Other\n', source: '[[beta#intro]]\n' },
    expected: { source: '[[archive/beta-old#intro|beta#intro]]\n' },
    targets: { source: ['archive/beta-old.mdx'] },
  },
  {
    name: 'new destination would steal an unmoved target',
    command: 'mkdir -p archive && mv notes/beta.mdx archive/beta.mdx',
    from: 'notes/beta',
    to: 'archive/beta',
    pages: { 'notes/beta': '# Moving\n', 'm/beta': '# Intended\n', source: '[[beta|Original]]\n' },
    expected: { source: '[[m/beta|Original]]\n' },
    targets: { source: ['m/beta.md'] },
  },
  {
    name: 'a same-stem page at the destination cannot capture an extensionless link',
    command: 'mv notes/beta.mdx archive/beta.mdx',
    from: 'notes/beta',
    to: 'archive/beta',
    pages: {
      'notes/beta': '# Beta\n',
      'archive/beta': '# Markdown sibling\n',
      source: '[[notes/beta]]\n',
    },
    expected: { source: '[[archive/beta.mdx|notes/beta]]\n' },
    targets: { source: ['archive/beta.mdx'] },
  },
  {
    name: 'folder batch preserves shorthand bytes and rewrites qualified links once',
    command: 'mv notes archive',
    from: 'notes',
    to: 'archive',
    pages: {
      'notes/beta': '# Beta\n',
      'notes/gamma': '[[beta]]\n',
      source: '[[beta]] [[GAMMA.md|Gamma]] [[notes/beta#intro| Beta ]]\r\n',
      control: 'Unrelated bytes.\r\n',
    },
    expected: {
      source: '[[beta]] [[GAMMA.md|Gamma]] [[archive/beta#intro| Beta ]]\r\n',
      'archive/gamma': '[[beta]]\n',
      control: 'Unrelated bytes.\r\n',
    },
    targets: {
      source: ['archive/beta.mdx', 'archive/gamma.md', 'archive/beta.mdx'],
      'archive/gamma': ['archive/beta.mdx'],
      control: [],
    },
  },
];

function fileOf(name: string): string {
  return `${name}${name === 'notes/beta' ? '.mdx' : '.md'}`;
}

test.each(cases)(
  'managed exec move: $name',
  async ({ command, from, to, pages, expected, targets }) => {
    let rig: FolderHostRig | undefined;
    let client: Awaited<ReturnType<typeof connectFetchMcpClient>> | undefined;
    try {
      rig = await bootFolderHostRig(
        Object.fromEntries(Object.entries(pages).map(([name, body]) => [fileOf(name), body])),
      );
      const root = rig.folder;
      client = await connectFetchMcpClient(`${rig.url}/brain-mcp`, fetch, { name: 'codex' });
      const connection = await rig.host.runtime.hocuspocus.openDirectConnection('source.md');
      try {
        const result = await client.callTool({ name: 'exec', arguments: { command } });
        expect(result.structuredContent, JSON.stringify(result)).toMatchObject({ exitCode: 0 });
        expect(existsSync(join(root, `${from}.md`))).toBe(false);
        expect(existsSync(join(root, `${from}.mdx`))).toBe(false);
        expect(existsSync(join(root, from))).toBe(false);
        const postPages = Object.keys(pages).map((page) =>
          page === from || page.startsWith(`${from}/`)
            ? `${to}${fileOf(page).slice(from.length)}`
            : fileOf(page),
        );
        const lookup = buildBrainWikiLinkLookup(postPages);
        for (const [name, body] of Object.entries(expected)) {
          const actual = readFileSync(join(root, `${name}.md`), 'utf8');
          expect(actual, name).toBe(body);
          const actualTargets = actual
            .split(/\r?\n/)
            .flatMap(matchWikiLinks)
            .map((link) => resolveWikiLinkTargetPath(link.target, lookup));
          expect(actualTargets, name).toEqual(targets[name]);
        }
        expect(connection.document?.getText('source').toString()).toBe(expected.source);
        const dead = await client.callTool({
          name: 'links',
          arguments: {
            op: {
              kind: 'list_dead',
              sourcePaths: Object.keys(expected).map((name) => `${name}.md`),
            },
          },
        });
        expect(dead.isError ?? false).toBe(false);
        expect(dead.structuredContent).toMatchObject({ items: [] });
      } finally {
        await connection.disconnect();
      }
    } finally {
      await client?.close();
      await rig?.close();
    }
  },
  60_000,
);
