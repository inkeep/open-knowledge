import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { linkIndexKeys } from '../link-index.ts';
import type { RenamedAssetMapping, RenamedFolderMapping } from '../rename-mappings.ts';
import { parseDocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import type {
  DocRenameMapping,
  DocRenameRequest,
  RenameCandidateQuery,
  RenameCandidateReader,
  StoredHeadEntry,
} from '../storage/providers.ts';
import {
  rewriteStoreRenameReferences,
  type StoreRenameReferenceDeps,
  tallyStoreRenameReferences,
} from './store-rename-references.ts';

const attribution = { actor: 'agent-test', session: 'session', summary: undefined };

const MIRRORED: Record<string, string> = {
  'guides/cafe-notes.md': '# Café notes\n\n[up](../ref/unrelated.md) ![logo](img/logo.png)\n',
  'guides/index.md': '# Guides\n',
  'guides/sub/deep.md': 'Up to [the notes](../cafe-notes.md).\n',
  'guides/sub/plain.md': 'No links at all.\n',
  'guides/sub/crumb.md': 'Back [up](../), [here](./) and [home](/).\n',
  'plan.md': '# Plan\n',
  'archive/plan.md': '# Archived plan\n',
  'roadmap.md': '# Roadmap\n',
  'projects/alpha/alpha.md': '# Alpha\n',
  'projects/alpha/notes.md': 'Back to [[alpha]].\n',
  '.agents/skills/writer/SKILL.md': 'Read [[references/style]] first.\n',
  '.agents/skills/writer/references/style.md': '# Style\n',
  'ref/wiki-full.md': 'see [[guides/cafe-notes]]\n',
  'ref/wiki-alias.md': 'see [[guides/cafe-notes|the notes]]\n',
  'ref/wiki-md-suffix.md': 'see [[guides/cafe-notes.md]]\n',
  'ref/wiki-anchor.md': 'see [[cafe-notes#Section]]\n',
  'ref/wiki-basename.md': 'see [[cafe-notes]]\n',
  'ref/wiki-slug.md': 'see [[Guides Café Notes]]\n',
  'ref/wiki-basename-slug.md': 'see [[Café  Notes]]\n',
  'ref/wiki-embed.md': '![[guides/cafe-notes]]\n',
  'ref/wiki-table.md': '| a |\n| --- |\n| [[cafe-notes\\|x]] |\n',
  'ref/md-relative.md': 'see [notes](../guides/cafe-notes.md)\n',
  'ref/md-root.md': 'see [notes](/guides/cafe-notes.md)\n',
  'ref/md-no-extension.md': 'see [notes](/guides/cafe-notes)\n',
  'ref/md-angle.md': 'see [notes](</guides/cafe-notes.md>)\n',
  'ref/md-reference-definition.md': 'see [notes][n]\n\n[n]: /guides/cafe-notes.md\n',
  'ref/jsx-mirror.md': '<Mirror src="guides/cafe-notes" anchor="a" />\n',
  'ref/folder-wiki.md': 'see [[guides]]\n',
  'ref/folder-md.md': 'see [guides](/guides/index.md)\n',
  'ref/folder-only.md': 'see [guides](/guides/)\n',
  'ref/subfolder-only.md': 'see [sub](../guides/sub/)\n',
  'ref/asset-folder-only.md': 'see [img](../guides/img/)\n',
  'ref/empty-sub-only.md': 'see [e](../guides/empty/)\n',
  'ref/bare-plan.md': 'see [[plan]]\n',
  'ref/bare-alpha.md': 'see [[alpha]]\n',
  'ref/alpha-path.md': 'see [[projects/alpha]]\n',
  'ref/asset-markdown.md': '![logo](/guides/img/logo.png)\n',
  'ref/asset-html.md': '<img src="/guides/img/logo.png" />\n',
  'ref/asset-wiki.md': '![[guides/img/logo.png]]\n',
  'ref/asset-jsx.md':
    '<WikiEmbedFile src="/guides/img/logo.png" target="/guides/img/logo.png" />\n',
  'ref/asset-cover.md': '---\ncover: guides/img/logo.png\n---\n\nbody\n',
  'ref/asset-banner.md': '---\nbanner: /guides/img/logo.png\n---\n\nbody\n',
  'ref/code-example.md': 'literal `[[guides/cafe-notes]]`\n',
  'ref/unrelated.md': 'nothing to see [[roadmap]]\n',
};

const LAGGING: Record<string, { readonly mirror?: string; readonly head: string }> = {
  'ref/lagging-unmirrored.md': { head: 'see [[cafe-notes]] and [[alpha]]\n' },
  'ref/lagging-stale.md': { mirror: 'nothing yet\n', head: 'see [notes](/guides/cafe-notes.md)\n' },
};

const RESIDENT: Record<string, string> = {
  'ref/resident-edited.md': 'see [[cafe-notes]] and [[guides]] and [[alpha]]\n',
};

interface Scenario {
  readonly title: string;
  readonly request: Pick<DocRenameRequest, 'scope' | 'from' | 'to'>;
  readonly assets?: readonly RenamedAssetMapping[];
}

const CARRIED_LOGO = { fromPath: 'guides/img/logo.png', toPath: 'handbook/img/logo.png' };

const SCENARIOS: readonly Scenario[] = [
  {
    title: 'a page moved to another folder and name',
    request: { scope: 'doc', from: 'guides/cafe-notes.md', to: 'handbook/journal.md' },
  },
  {
    title: 'a page renamed in place',
    request: { scope: 'doc', from: 'guides/cafe-notes.md', to: 'guides/cafe-journal.md' },
  },
  {
    title: 'a folder moved with its carried asset',
    request: { scope: 'subtree', from: 'guides', to: 'handbook' },
    assets: [CARRIED_LOGO],
  },
  {
    title: 'a page whose new name takes a bare wiki link by basename',
    request: { scope: 'doc', from: 'roadmap.md', to: 'a/alpha.md' },
  },
  {
    title: 'a page whose new name takes a basename and a slug link by identity',
    request: { scope: 'doc', from: 'roadmap.md', to: 'cafe-notes.md' },
  },
  {
    title: 'a folder note renamed away from index',
    request: { scope: 'doc', from: 'guides/index.md', to: 'guides/overview.md' },
  },
  {
    title: 'a page renamed into a folder note that takes a folder link',
    request: { scope: 'doc', from: 'roadmap.md', to: 'projects/alpha/index.md' },
  },
  {
    title: 'a folder holding a leaf-named folder note moved',
    request: { scope: 'subtree', from: 'projects', to: 'work' },
  },
  {
    title: 'a moved page with only an outbound relative link',
    request: { scope: 'doc', from: 'guides/sub/deep.md', to: 'deep.md' },
  },
  {
    title: 'a skill page moved out of its bundle',
    request: { scope: 'doc', from: '.agents/skills/writer/SKILL.md', to: 'notes/writer.md' },
  },
  {
    title: 'a lone asset moved',
    request: { scope: 'subtree', from: 'nothing-here', to: 'still-nothing' },
    assets: [{ fromPath: 'guides/img/logo.png', toPath: 'brand/logo.png' }],
  },
];

function openDocument(markdown: string): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return document;
}

interface Corpus {
  readonly mirrored: ReadonlyMap<string, string>;
  readonly lagging: ReadonlyMap<string, { readonly mirror?: string; readonly head: string }>;
  readonly resident: ReadonlyMap<string, string>;
}

function renamedCorpus(renameMap: ReadonlyMap<string, string>): Corpus {
  const renamed = <T>(entries: Record<string, T>) =>
    new Map(Object.entries(entries).map(([name, value]) => [renameMap.get(name) ?? name, value]));
  return { mirrored: renamed(MIRRORED), lagging: renamed(LAGGING), resident: renamed(RESIDENT) };
}

function renameMapOf(scenario: Scenario): Map<string, string> {
  const { scope, from, to } = scenario.request;
  const names = [...Object.keys(MIRRORED), ...Object.keys(LAGGING)];
  if (scope === 'doc') return new Map([[from, to]]);
  return new Map(
    names
      .filter((name) => name.startsWith(`${from}/`))
      .map((name) => [name, `${to}${name.slice(from.length)}`]),
  );
}

function foldersOf(scenario: Scenario): RenamedFolderMapping[] {
  const { scope, from, to } = scenario.request;
  return scope === 'subtree' && from !== to ? [{ fromFolder: from, toFolder: to }] : [];
}

function head(name: string, content: string): StoredHeadEntry {
  return { name: name as DocumentPath, content, changeKey: 'e1:1' };
}

function fullScan(corpus: Corpus): StoredHeadEntry[] {
  return [
    ...[...corpus.mirrored].map(([name, content]) => head(name, content)),
    ...[...corpus.lagging].map(([name, { head: content }]) => head(name, content)),
  ];
}

interface FenceProbe {
  readonly reader: RenameCandidateReader;
  readonly queries: RenameCandidateQuery[];
  readonly read: string[];
}

function fenceReader(corpus: Corpus, batchSize = 3): FenceProbe {
  const queries: RenameCandidateQuery[] = [];
  const read: string[] = [];
  const linkRows = new Map<string, Set<string>>();
  for (const [name, content] of corpus.mirrored) linkRows.set(name, linkIndexKeys(content));
  for (const [name, { mirror }] of corpus.lagging)
    if (mirror !== undefined) linkRows.set(name, linkIndexKeys(mirror));
  const reader: RenameCandidateReader = async (query) => {
    queries.push(query);
    const keys = new Set(query.keys);
    const moved = new Set<string>(query.movedDocs);
    const referrers = [...corpus.mirrored].filter(([name]) => {
      const rows = linkRows.get(name) ?? new Set();
      return [...rows].some((key) => keys.has(key)) || (moved.has(name) && rows.size > 0);
    });
    const lagging = [...corpus.lagging].map(([name, { head: content }]) => [name, content]);
    const pages = [...referrers, ...lagging].map(([name, content]) =>
      head(name as string, content as string),
    );
    const bytes = (entries: readonly (readonly [unknown, string])[]) =>
      entries.reduce((sum, [, content]) => sum + content.length, 0);
    return {
      linkIndex: 'complete',
      referrers: { docs: referrers.length, bytes: bytes(referrers) },
      unindexed: { docs: lagging.length, bytes: bytes(lagging as [string, string][]) },
      async *read() {
        for (let start = 0; start < pages.length; start += batchSize) {
          const batch = pages.slice(start, start + batchSize);
          read.push(...batch.map(({ name }) => name));
          yield batch;
        }
      },
    };
  };
  return { reader, queries, read };
}

function deps(corpus: Corpus, fenced?: RenameCandidateReader) {
  const staged: string[] = [];
  const headContent = new Map([
    ...corpus.mirrored,
    ...[...corpus.lagging].map(([name, { head: content }]) => [name, content] as const),
  ]);
  const residents = new Map(
    [...corpus.resident].map(([name, content]) => [name, openDocument(content)]),
  );
  const value: StoreRenameReferenceDeps = {
    documents: residents,
    documentNames: () => [...headContent.keys()].map(storedDocumentPath),
    filePaths: () => ['guides/img/logo.png'],
    textDocumentNames: () => [],
    readStoredHeads: async () => fullScan(corpus),
    readStoredHeadsCapped: async () => ({ truncated: false, heads: fullScan(corpus) }),
    linkCandidateCap: 5_000,
    ...(fenced === undefined ? {} : { fencedCandidates: fenced }),
    replayStoredState: async (name, into) => {
      const content = headContent.get(name);
      if (content === undefined) return { ok: false, reason: 'not-found' };
      Y.applyUpdate(into, Y.encodeStateAsUpdate(openDocument(content)));
      return { ok: true, version: { epoch: 'e1', seq: 1 } };
    },
    commitStagedWrites: async (commit) => {
      staged.push(...commit.writes.map(({ documentName }) => documentName));
      return { kind: 'committed', committed: [], unsettled: [] };
    },
    unloadResidents: async () => {},
  };
  return { value, staged };
}

function mappingsOf(renameMap: ReadonlyMap<string, string>): DocRenameMapping[] {
  return [...renameMap].map(([from, to]) => ({
    id: parseDocId(from),
    from: from as DocumentPath,
    to: to as DocumentPath,
  }));
}

async function rewrites(scenario: Scenario, fenced: boolean) {
  const renameMap = renameMapOf(scenario);
  const corpus = renamedCorpus(renameMap);
  const probe = fenced ? fenceReader(corpus) : undefined;
  const run = deps(corpus, probe?.reader);
  const rewritten = await rewriteStoreRenameReferences(
    run.value,
    mappingsOf(renameMap),
    scenario.assets ?? [],
    foldersOf(scenario),
    attribution,
    undefined,
  );
  return { rewritten, staged: [...run.staged].sort(), probe };
}

describe('the fenced rename candidate set matches the full scan', () => {
  test.each(SCENARIOS)('$title: the rewrite stages the same pages', async (scenario) => {
    const full = await rewrites(scenario, false);
    const fence = await rewrites(scenario, true);

    expect(full.rewritten.rewritten.length).toBeGreaterThan(0);
    expect(full.rewritten.skipped).toEqual([]);
    expect(
      full.staged.filter((name) => !fence.staged.includes(name)),
      'pages the full scan rewrites and the fence misses',
    ).toEqual([]);
    expect(fence.rewritten).toEqual(full.rewritten);
  });

  test('a folder move stages pages whose only link is to the folder or a folder inside it', async () => {
    const scenario = SCENARIOS.find(
      ({ title }) => title === 'a folder moved with its carried asset',
    );
    if (scenario === undefined) throw new Error('missing folder scenario');

    const { staged } = await rewrites(scenario, true);

    expect(staged).toEqual(
      expect.arrayContaining([
        'ref/folder-only.md',
        'ref/subfolder-only.md',
        'ref/asset-folder-only.md',
      ]),
    );
  });

  test('a page rename reads only linking, moved, lagging and resident pages', async () => {
    const { probe } = await rewrites(SCENARIOS[0] as Scenario, true);

    const read = new Set(probe?.read);
    expect(read.has('ref/unrelated.md')).toBe(false);
    expect(read.has('roadmap.md')).toBe(false);
    expect(read.has('ref/wiki-slug.md')).toBe(true);
    expect(read.has('ref/lagging-unmirrored.md')).toBe(true);
    expect(read.size).toBeLessThan(Object.keys(MIRRORED).length);
  });

  test.each([
    { title: 'a plain page', from: 'guides/cafe-notes.md', blank: false },
    { title: 'a folder note named index', from: 'guides/index.md', blank: true },
    { title: 'a folder note named after its folder', from: 'projects/alpha/alpha.md', blank: true },
  ])(
    'a rename of $title asks for pages linking by an empty key only when a breadcrumb link could resolve to it',
    async ({ from, blank }) => {
      const corpus = renamedCorpus(new Map());
      const probe = fenceReader(corpus);
      await tallyStoreRenameReferences(
        deps(corpus, probe.reader).value,
        {
          requests: [
            { scope: 'doc', from: from as DocumentPath, to: 'elsewhere/page.md' as DocumentPath },
          ],
        },
        [],
        [],
      );

      expect(probe.queries.map(({ keys }) => keys.includes(''))).toEqual([blank]);
    },
  );

  test('the link rewrite after the catalog commit asks for the moved pages by their new names', async () => {
    const renameMap = new Map([
      ['guides/cafe-notes.md', 'handbook/cafe-notes.md'],
      ['guides/sub/deep.md', 'handbook/sub/deep.md'],
      ['guides/index.md', 'handbook/index.md'],
    ]);
    const corpus = renamedCorpus(renameMap);
    const probe = fenceReader(corpus);
    await rewriteStoreRenameReferences(
      deps(corpus, probe.reader).value,
      mappingsOf(renameMap),
      [],
      [],
      attribution,
      undefined,
    );

    const [query] = probe.queries;
    expect(query?.movedDocs).toEqual(expect.arrayContaining([...renameMap.values()]));
    expect(query?.movedDocs).not.toContain('guides/cafe-notes.md');
    expect(query?.keys).toEqual(expect.arrayContaining(['notes', 'deep', 'guides', 'handbook']));
  });

  test('an extension-only rename reads the closed pages that link the old name with its extension', async () => {
    const renameMap = new Map([['guides/plan.md', 'guides/plan.mdx']]);
    const corpus: Corpus = {
      mirrored: new Map([
        ['guides/plan.mdx', '# Plan\n'],
        ['notes/ref.md', 'See [[guides/plan.md]]\n'],
      ]),
      lagging: new Map(),
      resident: new Map(),
    };
    const probe = fenceReader(corpus);
    await rewriteStoreRenameReferences(
      deps(corpus, probe.reader).value,
      mappingsOf(renameMap),
      [],
      [],
      attribution,
      undefined,
    );

    expect(probe.read).toContain('notes/ref.md');
  });

  test('a rename does not read closed pages whose only shared key is a Markdown extension', async () => {
    const renameMap = new Map([['guides/plan.md', 'guides/archive.md']]);
    const corpus: Corpus = {
      mirrored: new Map([
        ['guides/archive.md', '# Plan\n'],
        ['notes/ref.md', 'See [[guides/plan]]\n'],
        ['notes/unrelated.md', 'See [[other.md]] and [[elsewhere.mdx]]\n'],
      ]),
      lagging: new Map(),
      resident: new Map(),
    };
    const probe = fenceReader(corpus);
    await rewriteStoreRenameReferences(
      deps(corpus, probe.reader).value,
      mappingsOf(renameMap),
      [],
      [],
      attribution,
      undefined,
    );

    expect(probe.read).toContain('notes/ref.md');
    expect(probe.read).not.toContain('notes/unrelated.md');
  });

  test('a rename asks for a bounded candidate count before the catalog commit, reading no page, and again after it', async () => {
    const scenario = SCENARIOS[0] as Scenario;
    const corpus = renamedCorpus(new Map());
    const before = fenceReader(corpus);
    const tally = await tallyStoreRenameReferences(
      deps(corpus, before.reader).value,
      {
        requests: [
          {
            scope: 'doc',
            from: scenario.request.from as DocumentPath,
            to: scenario.request.to as DocumentPath,
          },
        ],
      },
      [],
      [],
    );
    const after = await rewrites(scenario, true);

    expect(tally).toBeUndefined();
    expect(before.read).toEqual([]);
    expect(before.queries.map(({ stage, maxDocs }) => ({ stage, maxDocs }))).toEqual([
      { stage: 'before-commit', maxDocs: 5_000 },
    ]);
    expect(after.probe?.queries.map(({ stage, maxDocs }) => ({ stage, maxDocs }))).toEqual([
      { stage: 'after-commit', maxDocs: 5_000 },
    ]);
  });
});

function budgetReader(
  referrers: { docs: number; bytes: number },
  unindexed: { docs: number; bytes: number },
): RenameCandidateReader & { readonly reads: number[] } {
  const reads: number[] = [];
  return Object.assign(
    async () => ({
      linkIndex: 'complete' as const,
      referrers,
      unindexed,
      async *read() {
        reads.push(1);
        yield [];
      },
    }),
    { reads },
  );
}

const DOC_RENAME: DocRenameRequest = {
  scope: 'doc',
  from: 'guides/cafe-notes.md' as DocumentPath,
  to: 'handbook/journal.md' as DocumentPath,
  attribution,
};

const MIB = 1024 * 1024;

describe('the fenced rename candidate budget', () => {
  test.each([
    {
      title: 'more linking pages than the page budget',
      referrers: { docs: 5_001, bytes: 1 },
      unindexed: { docs: 0, bytes: 0 },
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
    },
    {
      title: 'linking pages holding more than 32 MiB',
      referrers: { docs: 2, bytes: 32 * MIB + 1 },
      unindexed: { docs: 0, bytes: 0 },
      notRewritten: { reason: 'too_much_linking_text', cap: 5_000 },
    },
  ])(
    'a rename with $title tallies links not rewritten before the catalog commit without reading a page',
    async ({ referrers, unindexed, notRewritten }) => {
      const reader = budgetReader(referrers, unindexed);
      const run = deps(renamedCorpus(new Map()), reader);

      const tally = await tallyStoreRenameReferences(run.value, { requests: [DOC_RENAME] }, [], []);

      expect(tally).toEqual(notRewritten);
      expect(reader.reads).toEqual([]);
      expect(run.staged).toEqual([]);
    },
  );

  test.each([
    {
      title: 'lagging or queued pages that take the count past the page budget',
      referrers: { docs: 4_000, bytes: MIB },
      unindexed: { docs: 1_001, bytes: 0 },
    },
    {
      title: 'lagging or queued pages that take the bytes past 32 MiB',
      referrers: { docs: 10, bytes: 30 * MIB },
      unindexed: { docs: 10, bytes: 3 * MIB },
    },
  ])(
    'a rename with $title is refused as retryable before the catalog commit without reading a page',
    async ({ referrers, unindexed }) => {
      const reader = budgetReader(referrers, unindexed);
      const run = deps(renamedCorpus(new Map()), reader);

      const refused = await tallyStoreRenameReferences(
        run.value,
        { requests: [DOC_RENAME] },
        [],
        [],
      ).catch((error: unknown) => error);

      expect(refused).toBeInstanceOf(LinkCandidatesOverCapError);
      expect((refused as LinkCandidatesOverCapError).retryable).toBe(true);
      expect(reader.reads).toEqual([]);
    },
  );

  test('a rename exactly at the page and byte budget tallies nothing to report and reads no page', async () => {
    const reader = budgetReader({ docs: 4_000, bytes: 16 * MIB }, { docs: 1_000, bytes: 16 * MIB });
    const run = deps(renamedCorpus(new Map()), reader);

    const tally = await tallyStoreRenameReferences(run.value, { requests: [DOC_RENAME] }, [], []);

    expect(tally).toBeUndefined();
    expect(reader.reads).toEqual([]);
  });

  test('the link update after the catalog commit over the budget reports links not rewritten without reading a page', async () => {
    const reader = budgetReader({ docs: 9_000, bytes: 64 * MIB }, { docs: 9_000, bytes: 64 * MIB });
    const run = deps(renamedCorpus(new Map()), reader);

    const links = await rewriteStoreRenameReferences(
      run.value,
      mappingsOf(new Map([['guides/cafe-notes.md', 'handbook/journal.md']])),
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
    });
    expect(reader.reads).toEqual([]);
    expect(run.staged).toEqual([]);
  });

  test.each([
    {
      title: 'lagging or queued pages that take the count past the page budget',
      referrers: { docs: 4_000, bytes: MIB },
      unindexed: { docs: 1_001, bytes: 0 },
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
    },
    {
      title: 'lagging or queued pages that take the bytes past 32 MiB',
      referrers: { docs: 10, bytes: 30 * MIB },
      unindexed: { docs: 10, bytes: 3 * MIB },
      notRewritten: { reason: 'too_much_linking_text', cap: 5_000 },
    },
    {
      title:
        'the moved page queued for its own re-resolution beside linking pages at the page budget',
      referrers: { docs: 5_000, bytes: MIB },
      unindexed: { docs: 1, bytes: 0 },
      notRewritten: { reason: 'too_many_linking_documents', cap: 5_000 },
    },
  ])(
    'the link update after the catalog commit with $title reports links not rewritten without reading a page',
    async ({ referrers, unindexed, notRewritten }) => {
      const reader = budgetReader(referrers, unindexed);
      const run = deps(renamedCorpus(new Map()), reader);

      const links = await rewriteStoreRenameReferences(
        run.value,
        mappingsOf(new Map([['guides/cafe-notes.md', 'handbook/journal.md']])),
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({ rewritten: [], skipped: [], notRewritten });
      expect(reader.reads).toEqual([]);
      expect(run.staged).toEqual([]);
    },
  );

  test('the link update after the catalog commit exactly at the page and byte budget reads the candidates', async () => {
    const reader = budgetReader({ docs: 4_000, bytes: 16 * MIB }, { docs: 1_000, bytes: 16 * MIB });
    const run = deps(renamedCorpus(new Map()), reader);

    const links = await rewriteStoreRenameReferences(
      run.value,
      mappingsOf(new Map([['guides/cafe-notes.md', 'handbook/journal.md']])),
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({ rewritten: [], skipped: [] });
    expect(reader.reads).toEqual([1]);
  });

  test('a rename whose links cannot all be found yet is refused as retryable before the catalog commit', async () => {
    const run = deps(renamedCorpus(new Map()), async () => ({
      linkIndex: 'incomplete',
      condition: 'backfill',
    }));

    const refused = await tallyStoreRenameReferences(
      run.value,
      { requests: [DOC_RENAME] },
      [],
      [],
    ).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(LinkCandidatesOverCapError);
    expect((refused as LinkCandidatesOverCapError).retryable).toBe(true);
    expect(run.staged).toEqual([]);
  });
});
