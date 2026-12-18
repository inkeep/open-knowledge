import type { Document } from '@hocuspocus/server';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { assetReferenceNeedles } from '../asset-reference-candidates.ts';
import { MissingBrainActionAuthorityError } from '../brain-action-authority.ts';
import { DocumentAdmissionRefusedError } from '../document-admission.ts';
import { createWikiRenameContext } from '../managed-rename-rewrite.ts';
import { parseDocId } from '../storage/doc-id.ts';
import {
  AgentWriteRefusedError,
  type CappedStoredHeads,
  type DocRenameRequest,
  type HistoryReadRefusal,
  type RenameCandidateReader,
  SEGMENT_REFUSED_ERROR_NAME,
  type StagedWritesCommit,
  StaleStagedWriteError,
  StorageFullRefusedError,
  type StoredHeadEntry,
  type UnsettledResident,
  WRITE_LEASE_LOST_ERROR_NAME,
} from '../storage/providers.ts';
import {
  classifyPageFailure,
  LINK_REWRITE_CHUNK_PAGES,
  previewStoreRenameReferences,
  referenceRewriter,
  rewriteStoreRenameReferences,
  type StoreRenameReferenceDeps,
  tallyStoreRenameReferences,
} from './store-rename-references.ts';

const attribution = { actor: 'agent-test', session: 'session', summary: undefined };

function storedHeads(pages: Record<string, string>): StoredHeadEntry[] {
  return Object.entries(pages).map(([name, content]) => ({
    name: name as DocumentPath,
    content,
    changeKey: '1',
  }));
}

function cappedCorpus(heads: readonly StoredHeadEntry[]) {
  const limits: number[] = [];
  const readStoredHeadsCapped = async ({
    limit,
  }: {
    limit: number;
  }): Promise<CappedStoredHeads> => {
    limits.push(limit);
    return heads.length > limit ? { truncated: true } : { truncated: false, heads };
  };
  return { readStoredHeadsCapped, limits };
}

function openDocument(markdown: string): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, markdown);
  return document;
}

function storeDeps(options: {
  readonly pages: Record<string, string>;
  readonly names?: readonly string[];
  readonly cap?: number | 'uncapped';
  readonly resident?: ReadonlyMap<string, Y.Doc>;
}) {
  const heads = storedHeads(options.pages);
  const corpus = cappedCorpus(heads);
  const fullReads: number[] = [];
  const replayed: string[] = [];
  const commits: StagedWritesCommit[] = [];
  const deps: StoreRenameReferenceDeps = {
    documents: (options.resident ?? new Map()) as unknown as ReadonlyMap<string, Document>,
    documentNames: () => (options.names ?? Object.keys(options.pages)).map(storedDocumentPath),
    filePaths: () => [CARRIED_ASSET.fromPath, CARRIED_ASSET.toPath],
    textDocumentNames: () => [],
    readStoredHeads: async () => {
      fullReads.push(heads.length);
      return heads;
    },
    ...(options.cap === 'uncapped'
      ? {}
      : {
          readStoredHeadsCapped: corpus.readStoredHeadsCapped,
          linkCandidateCap: options.cap ?? 100,
        }),
    replayStoredState: async (name, into) => {
      replayed.push(name);
      const page = options.pages[name];
      if (page === undefined) return { ok: false, reason: 'not-found' };
      Y.applyUpdate(into, Y.encodeStateAsUpdate(openDocument(page)));
      return { ok: true, version: { epoch: 'e1', seq: 1 } };
    },
    commitStagedWrites: async (commit) => {
      commits.push(commit);
      return { kind: 'committed', committed: [], unsettled: [] };
    },
    unloadResidents: async () => {},
  };
  return { deps, limits: corpus.limits, fullReads, replayed, commits };
}

function renameRequest(
  scope: DocRenameRequest['scope'],
  from: string,
  to: string,
): DocRenameRequest {
  return { scope, from: from as DocumentPath, to: to as DocumentPath, attribution };
}

const RENAMED_DOCUMENT = { from: 'guides/cafe-notes.md', to: 'handbook/journal.md' } as const;

const RENAMED_LINK_TEXT = 'guides/cafe-notes';

const CARRIED_ASSET = { fromPath: 'guides/img/logo.png', toPath: 'handbook/img/logo.png' } as const;

const LINK_FORMS = [
  { form: 'wiki link by full name', page: 'see [[guides/cafe-notes]]\n' },
  { form: 'wiki link by basename', page: 'see [[cafe-notes]]\n' },
  { form: 'wiki link by slug', page: 'see [[Guides Café Notes]]\n' },
  { form: 'wiki link by basename slug', page: 'see [[Café  Notes]]\n' },
  { form: 'relative markdown link', page: 'see [notes](../guides/cafe-notes.md)\n' },
  { form: 'root-anchored markdown link', page: 'see [notes](/guides/cafe-notes.md)\n' },
  { form: 'carried-asset link', page: '![logo](../guides/img/logo.png)\n' },
  { form: 'asset cover', page: '---\ncover: guides/img/logo.png\n---\n\nbody\n' },
] as const;

function substringNeedles(): string[] {
  const from = RENAMED_LINK_TEXT;
  const basename = from.slice(from.lastIndexOf('/') + 1);
  return [
    from,
    basename,
    toWikiLinkSlug(from),
    toWikiLinkSlug(basename),
    ...assetReferenceNeedles([CARRIED_ASSET.fromPath]),
  ];
}

describe('store rename reference discovery', () => {
  test('folder-sync previews rebase file-block sources while preserving project targets', async () => {
    const source = '![[docs/pic.png]]\n<WikiEmbedFile src="../pic.png" target="docs/pic.png" />\n';
    const { deps } = storeDeps({
      pages: {
        'docs/deep/page.md': source,
        'archive/deep/other.md': '![[pic.png]]\n',
      },
    });
    const preview = await previewStoreRenameReferences(
      { ...deps, filePaths: () => ['docs/pic.png', 'archive/deep/pic.png'] },
      {
        from: storedDocumentPath('docs/deep/page.md'),
        to: storedDocumentPath('archive/deep/page.md'),
      },
    );
    expect(preview.candidates).toEqual(['docs/deep/page.md']);
    expect(preview.rewrite(source, storedDocumentPath('docs/deep/page.md'))).toEqual({
      markdown:
        '![[docs/pic.png]]\n<WikiEmbedFile src="../../docs/pic.png" target="docs/pic.png" />\n',
      rewrites: 1,
    });
    expect(preview.rewrite('![[pic.png]]\n', storedDocumentPath('archive/deep/other.md'))).toEqual({
      markdown: '![[pic.png]]\n',
      rewrites: 0,
    });
  });

  test('a rename rewrites every form of link to the renamed page and its carried asset', async () => {
    const pages = Object.fromEntries(
      LINK_FORMS.map(({ page }, index) => [`notes/page-${index}.md`, page]),
    );
    const { deps, commits } = storeDeps({
      pages: { ...pages, [RENAMED_DOCUMENT.to]: '# Café notes\n' },
    });

    const rewritten = await rewriteStoreRenameReferences(
      deps,
      [
        {
          id: parseDocId(RENAMED_DOCUMENT.from),
          from: RENAMED_DOCUMENT.from as DocumentPath,
          to: RENAMED_DOCUMENT.to as DocumentPath,
        },
      ],
      [CARRIED_ASSET],
      [],
      attribution,
      undefined,
    );

    const rewrittenNames = new Set(rewritten.rewritten.map(({ documentPath }) => documentPath));
    expect(
      LINK_FORMS.filter(
        (_, index) => !rewrittenNames.has(storedDocumentPath(`notes/page-${index}.md`)),
      ).map(({ form }) => form),
    ).toEqual([]);
    expect(rewritten.skipped).toEqual([]);
    expect(commits).toHaveLength(1);
  });

  test('substring needles from the renamed names miss the slug-form wiki links', () => {
    const needles = substringNeedles().map((needle) => needle.toLowerCase());
    expect(
      LINK_FORMS.filter(
        ({ page }) => !needles.some((needle) => page.toLowerCase().includes(needle)),
      ).map(({ form }) => form),
    ).toEqual(['wiki link by slug', 'wiki link by basename slug']);
  });

  test.each(['doc', 'subtree'] as const)(
    'a %s rename with more stored pages than the cap tallies links not rewritten before any page is read',
    async (scope) => {
      const { deps, limits, replayed } = storeDeps({
        pages: {
          'guides/cafe-notes.md': '# notes\n',
          'notes/a.md': 'see [[guides/cafe-notes]]\n',
          'notes/b.md': 'see [[guides/cafe-notes]]\n',
        },
        cap: 2,
      });
      const request =
        scope === 'doc'
          ? renameRequest(scope, RENAMED_DOCUMENT.from, RENAMED_DOCUMENT.to)
          : renameRequest(scope, 'guides', 'handbook');

      const tally = await tallyStoreRenameReferences(deps, { requests: [request] }, [], []);

      expect(tally).toEqual({ reason: 'too_many_linking_documents', cap: 2 });
      expect(limits).toEqual([2]);
      expect(replayed).toEqual([]);
    },
  );

  test("a committed rename's link update in a brain past the cap rewrites every linking page from its stored state", async () => {
    const { deps, limits, fullReads, replayed, commits } = storeDeps({
      pages: {
        'handbook/cafe-notes.md': '# notes\n',
        'notes/a.md': 'see [[guides/cafe-notes]]\n',
        'notes/b.md': 'see [[guides/cafe-notes]]\n',
      },
      cap: 2,
    });

    const rewritten = await rewriteStoreRenameReferences(
      deps,
      [
        {
          id: parseDocId('guides/cafe-notes.md'),
          from: 'guides/cafe-notes.md' as DocumentPath,
          to: 'handbook/cafe-notes.md' as DocumentPath,
        },
      ],
      [],
      [],
      attribution,
      undefined,
    );

    expect(limits).toEqual([]);
    expect(fullReads).toEqual([3]);
    expect(rewritten).toEqual({
      rewritten: [
        { documentPath: 'notes/a.md', rewrites: 1 },
        { documentPath: 'notes/b.md', rewrites: 1 },
      ],
      skipped: [],
    });
    expect(replayed.sort()).toEqual(['notes/a.md', 'notes/b.md']);
    expect(commits).toHaveLength(1);
  });

  test('a rename without a cap reads every stored page and is never refused for size', async () => {
    const linking = Object.fromEntries(
      Array.from({ length: 150 }, (_, index) => [
        `notes/page-${String(index).padStart(3, '0')}.md`,
        'see [[guides/cafe-notes]]\n',
      ]),
    );
    const preflight = storeDeps({
      pages: { 'guides/cafe-notes.md': '# notes\n', ...linking },
      cap: 'uncapped',
    });
    const rewrite = storeDeps({
      pages: { 'handbook/cafe-notes.md': '# notes\n', ...linking },
      cap: 'uncapped',
    });

    const tally = await tallyStoreRenameReferences(
      preflight.deps,
      { requests: [renameRequest('subtree', 'guides', 'handbook')] },
      [],
      [],
    );
    const rewritten = await rewriteStoreRenameReferences(
      rewrite.deps,
      [
        {
          id: parseDocId('guides/cafe-notes.md'),
          from: 'guides/cafe-notes.md' as DocumentPath,
          to: 'handbook/cafe-notes.md' as DocumentPath,
        },
      ],
      [],
      [],
      attribution,
      undefined,
    );

    expect(tally).toBeUndefined();
    expect([preflight.fullReads, rewrite.fullReads]).toEqual([[], [151]]);
    expect(preflight.replayed).toEqual([]);
    expect(rewritten.rewritten.map(({ documentPath }) => documentPath)).toEqual(
      Object.keys(linking),
    );
    expect(rewrite.commits.map(({ writes }) => writes.length)).toEqual([64, 64, 22]);
  });

  test('a folder rename rewrites a link to a registry document that has no stored page yet', async () => {
    const { deps, commits } = storeDeps({
      pages: { 'notes/a.md': 'see [[guides/unmirrored]]\n' },
      names: ['notes/a.md', 'handbook/unmirrored.md'],
    });

    const links = await rewriteStoreRenameReferences(
      deps,
      [
        {
          from: storedDocumentPath('guides/unmirrored.md'),
          to: storedDocumentPath('handbook/unmirrored.md'),
        },
      ],
      [],
      [{ fromFolder: 'guides', toFolder: 'handbook' }],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/a.md', rewrites: 1 }],
      skipped: [],
    });
    expect(commits.flatMap(({ writes }) => writes.map((w) => w.documentName))).toEqual([
      'notes/a.md',
    ]);
  });
});

function redeletedUnits(seed: Y.Doc, update: Uint8Array): number {
  const deleted = Y.createDeleteSetFromStructStore(seed.store);
  let units = 0;
  for (const [client, ranges] of Y.decodeUpdate(update).ds.clients) {
    for (const { clock, len } of ranges) {
      for (let offset = 0; offset < len; offset++) {
        if (Y.isDeleted(deleted, Y.createID(client, clock + offset))) units++;
      }
    }
  }
  return units;
}

function documentWithHistory(rounds: number): Y.Doc {
  const live = new Y.Doc();
  const text = live.getText('source');
  text.insert(0, `${'- a line of notes\n'.repeat(100)}see [[old-name]]\n`);
  for (let round = 0; round < rounds; round++) {
    const editor = new Y.Doc();
    Y.applyUpdate(editor, Y.encodeStateAsUpdate(live));
    const edited = editor.getText('source');
    const at = (round * 31) % 1500;
    edited.delete(at, 4);
    edited.insert(at, `r${round}`);
    Y.applyUpdate(live, Y.encodeStateAsUpdate(editor, Y.encodeStateVector(live)));
    editor.destroy();
  }
  return live;
}

describe('rewriting links after a rename in the store', () => {
  function contendedRig(outcome: 'first' | 'recovered' | 'exhausted') {
    const live = openDocument('See [[old-name]].\n');
    const { deps } = storeDeps({
      pages: { 'notes.md': 'See [[old-name]].\n', 'other.md': 'Also [[old-name]].\n' },
      resident: new Map([['notes.md', live]]),
    });
    const sizes: number[] = [];
    const contended: StoreRenameReferenceDeps = {
      ...deps,
      replayStoredState: async (name, into) => {
        if (name === 'notes.md') {
          Y.applyUpdate(into, Y.encodeStateAsUpdate(live));
          return { ok: true, version: { epoch: 'e1', seq: 1 } };
        }
        return deps.replayStoredState(name, into);
      },
      commitStagedWrites: async (commit) => {
        sizes.push(commit.writes.length);
        const touchesNotes = commit.writes.some(({ documentName }) => documentName === 'notes.md');
        if (
          touchesNotes &&
          (outcome === 'exhausted' || (outcome === 'recovered' && sizes.length === 1))
        )
          live.getText('source').insert(live.getText('source').length, 'Concurrent note.\n');
        for (const { documentName } of commit.writes)
          commit.validateResident?.(documentName, deps.documents.get(documentName));
        for (const write of commit.writes)
          if (write.documentName === 'notes.md') Y.applyUpdate(live, write.update);
        return { kind: 'committed', committed: [], unsettled: [] };
      },
    };
    return { live, contended, sizes };
  }

  test('a linking page that changes once is re-prepared alone and committed', async () => {
    const { live, contended, sizes } = contendedRig('recovered');
    try {
      const links = await rewriteStoreRenameReferences(
        contended,
        [{ from: storedDocumentPath('old-name.md'), to: storedDocumentPath('new-name.md') }],
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({
        rewritten: [
          { documentPath: 'notes.md', rewrites: 1 },
          { documentPath: 'other.md', rewrites: 1 },
        ],
        skipped: [],
      });
      expect(live.getText('source').toString()).toBe(
        'See [[new-name|old-name]].\nConcurrent note.\n',
      );
      expect(sizes).toEqual([2, 1, 1]);
    } finally {
      live.destroy();
    }
  });

  test('a linking page edited on every attempt is reported as changing after four tries and the others are rewritten', async () => {
    const { live, contended, sizes } = contendedRig('exhausted');
    try {
      const links = await rewriteStoreRenameReferences(
        contended,
        [{ from: storedDocumentPath('old-name.md'), to: storedDocumentPath('new-name.md') }],
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({
        rewritten: [{ documentPath: 'other.md', rewrites: 1 }],
        skipped: [{ documentPath: 'notes.md', reason: 'changing' }],
      });
      expect(live.getText('source').toString()).toBe(
        `See [[old-name]].\n${'Concurrent note.\n'.repeat(5)}`,
      );
      expect(sizes).toEqual([2, 1, 1, 1, 1, 1]);
    } finally {
      live.destroy();
    }
  });

  test('an untouched linking page commits in one batch', async () => {
    const { live, contended, sizes } = contendedRig('first');
    try {
      const links = await rewriteStoreRenameReferences(
        contended,
        [{ from: storedDocumentPath('old-name.md'), to: storedDocumentPath('new-name.md') }],
        [],
        [],
        attribution,
        undefined,
      );

      expect(links.rewritten.map(({ documentPath }) => documentPath)).toEqual([
        'notes.md',
        'other.md',
      ]);
      expect(live.getText('source').toString()).toBe('See [[new-name|old-name]].\n');
      expect(sizes).toEqual([2]);
    } finally {
      live.destroy();
    }
  });

  test('the staged rewrite of a document with a long deletion history carries only its own deletions', async () => {
    const live = documentWithHistory(100);
    const name = 'notes.md' as DocumentPath;
    const commits: StagedWritesCommit[] = [];

    const rewritten = await rewriteStoreRenameReferences(
      {
        documents: new Map([[name, live as unknown as Document]]),
        documentNames: () => [name, storedDocumentPath('new-name.md')],
        filePaths: () => [],
        textDocumentNames: () => [],
        readStoredHeads: async () => [],
        replayStoredState: async (_name, into) => {
          Y.applyUpdate(into, Y.encodeStateAsUpdate(live));
          return { ok: true, version: { epoch: 'test', seq: 1 } };
        },
        commitStagedWrites: async (commit) => {
          commits.push(commit);
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
      [
        {
          id: parseDocId('old-name.md'),
          from: 'old-name.md' as DocumentPath,
          to: 'new-name.md' as DocumentPath,
        },
      ],
      [],
      [],
      { actor: 'agent-test', session: 'session', summary: undefined },
      undefined,
    );

    expect(rewritten).toEqual({ rewritten: [{ documentPath: name, rewrites: 1 }], skipped: [] });
    const [write] = commits[0]?.writes ?? [];
    const update = write?.update ?? new Uint8Array();
    expect(redeletedUnits(live, update)).toBe(0);
    expect(update.byteLength).toBeLessThan(128);
    const expected = live
      .getText('source')
      .toString()
      .replace('[[old-name]]', '[[new-name|old-name]]');
    Y.applyUpdate(live, update);
    expect(live.getText('source').toString()).toBe(expected);
    live.destroy();
  });

  test.each<HistoryReadRefusal>([
    { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
    { ok: false, reason: 'version-unreadable', cause: 'gap' },
    { ok: false, reason: 'version-unreadable', cause: 'quarantined' },
  ])(
    'a linking page whose stored state cannot be read ($reason, $cause) is skipped as unreadable and the other pages are rewritten',
    async (refusal) => {
      const { deps, commits } = storeDeps({
        pages: {
          'new-name.md': '# notes\n',
          'notes/a.md': 'see [[old-name]]\n',
          'notes/b.md': 'see [[old-name]]\n',
        },
      });

      const links = await rewriteStoreRenameReferences(
        {
          ...deps,
          replayStoredState: (name, into) =>
            name === 'notes/a.md' ? Promise.resolve(refusal) : deps.replayStoredState(name, into),
        },
        [{ from: storedDocumentPath('old-name.md'), to: storedDocumentPath('new-name.md') }],
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({
        rewritten: [{ documentPath: 'notes/b.md', rewrites: 1 }],
        skipped: [{ documentPath: 'notes/a.md', reason: 'unreadable' }],
      });
      expect(commits.flatMap(({ writes }) => writes.map((w) => w.documentName))).toEqual([
        'notes/b.md',
      ]);
    },
  );

  test('a linking page whose stored state is gone is skipped and the other linking pages are rewritten', async () => {
    const { deps, commits } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/a.md': 'see [[old-name]]\n',
        'notes/b.md': 'see [[old-name]]\n',
      },
    });

    const rewritten = await rewriteStoreRenameReferences(
      {
        ...deps,
        replayStoredState: (name, into) =>
          name === 'notes/a.md'
            ? Promise.resolve({ ok: false, reason: 'not-found' })
            : deps.replayStoredState(name, into),
      },
      [
        {
          id: parseDocId('old-name.md'),
          from: 'old-name.md' as DocumentPath,
          to: 'new-name.md' as DocumentPath,
        },
      ],
      [],
      [],
      attribution,
      undefined,
    );

    expect(rewritten).toEqual({
      rewritten: [{ documentPath: 'notes/b.md', rewrites: 1 }],
      skipped: [],
    });
    expect(commits.flatMap(({ writes }) => writes.map(({ documentName }) => documentName))).toEqual(
      ['notes/b.md'],
    );
  });

  test.each(['![](pic.png)\n', '<img src="pic.png" />\n'])(
    'a moved page still open under its old name is rewritten only under its new name: %s',
    async (content) => {
      const stillOpen = openDocument(content);
      const moved = openDocument(content);
      const loaded = new Map<string, Y.Doc>([
        ['a/note.md', stillOpen],
        ['b/note.md', moved],
      ]);
      const commits: StagedWritesCommit[] = [];

      const rewritten = await rewriteStoreRenameReferences(
        {
          documents: new Map([['a/note.md', stillOpen as unknown as Document]]),
          documentNames: () => [storedDocumentPath('b/note.md')],
          filePaths: () => ['b/pic.png'],
          textDocumentNames: () => [],
          readStoredHeads: async () => storedHeads({ 'b/note.md': content }),
          replayStoredState: async (name, into) => {
            const stored = loaded.get(name);
            if (!stored) return { ok: false, reason: 'not-found' };
            Y.applyUpdate(into, Y.encodeStateAsUpdate(stored));
            return { ok: true, version: { epoch: 'e1', seq: 1 } };
          },
          commitStagedWrites: async (commit) => {
            commits.push(commit);
            return { kind: 'committed', committed: [], unsettled: [] };
          },
        },
        [
          {
            id: parseDocId('a/note.md'),
            from: 'a/note.md' as DocumentPath,
            to: 'b/note.md' as DocumentPath,
          },
        ],
        [],
        [],
        { actor: 'agent-test', session: 'session', summary: undefined },
        undefined,
      );

      expect(rewritten).toEqual({
        rewritten: [{ documentPath: 'b/note.md', rewrites: 1 }],
        skipped: [],
      });
      expect(
        commits.flatMap(({ writes }) => writes.map(({ documentName }) => documentName)),
      ).toEqual(['b/note.md']);
    },
  );
});

describe('links a move cannot rewrite are skipped or reported, never thrown', () => {
  const MOVE = [{ from: storedDocumentPath('old-name.md'), to: storedDocumentPath('new-name.md') }];

  function linkingPages(count: number): Record<string, string> {
    return Object.fromEntries(
      Array.from({ length: count }, (_, index) => [
        `notes/page-${String(index).padStart(3, '0')}.md`,
        'see [[old-name]]\n',
      ]),
    );
  }

  test('a page whose rewrite would grow it past the page line is skipped as too_large and left unchanged', async () => {
    const { deps, commits } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/short.md': 'see [[old-name]]\n',
        'notes/long.md': `${'x'.repeat(40)} [[old-name]]\n`,
      },
    });

    const links = await rewriteStoreRenameReferences(
      { ...deps, pageGrowthLimit: 48 },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/short.md', rewrites: 1 }],
      skipped: [{ documentPath: 'notes/long.md', reason: 'too_large' }],
    });
    expect(commits.flatMap(({ writes }) => writes.map((w) => w.documentName))).toEqual([
      'notes/short.md',
    ]);
  });

  test('an open page that could not be refreshed is unloaded and still counted as rewritten', async () => {
    const live = openDocument('see [[old-name]]\n');
    const { deps } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes.md': 'see [[old-name]]\n' },
      resident: new Map([['notes.md', live]]),
    });
    const unloaded: (readonly UnsettledResident[])[] = [];

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        replayStoredState: async (_name, into) => {
          Y.applyUpdate(into, Y.encodeStateAsUpdate(live));
          return { ok: true, version: { epoch: 'e1', seq: 1 } };
        },
        commitStagedWrites: async () => ({
          kind: 'committed',
          committed: [],
          unsettled: ['notes.md' as DocumentPath],
        }),
        unloadResidents: async (unsettled) => {
          unloaded.push(unsettled);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({ rewritten: [{ documentPath: 'notes.md', rewrites: 1 }], skipped: [] });
    expect(unloaded).toEqual([['notes.md']]);
    live.destroy();
  });

  test('open pages rewritten before the candidate read broke off are still unloaded', async () => {
    const pages = linkingPages(70);
    const names = Object.keys(pages);
    const reader: RenameCandidateReader = async () => ({
      linkIndex: 'complete',
      referrers: { docs: 70, bytes: 1 },
      unindexed: { docs: 0, bytes: 0 },
      async *read() {
        yield storedHeads(
          Object.fromEntries(names.slice(0, 64).map((name) => [name, pages[name]])),
        );
        throw new Error('the mirror went away');
      },
    });
    const { deps } = storeDeps({ pages: { 'new-name.md': '# notes\n', ...pages } });
    const unloaded: (readonly UnsettledResident[])[] = [];

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        fencedCandidates: reader,
        commitStagedWrites: async (commit) => ({
          kind: 'committed',
          committed: [],
          unsettled: [commit.writes[0]?.documentName as DocumentPath],
        }),
        unloadResidents: async (unsettled) => {
          unloaded.push(unsettled);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links.rewritten).toHaveLength(64);
    expect(links.notRewritten).toEqual({ reason: 'failed', message: 'the mirror went away' });
    expect(unloaded).toEqual([['notes/page-000.md']]);
  });

  test('a chunk whose admission cannot be released is still reported as rewritten', async () => {
    const { deps, commits } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/a.md': 'see [[old-name]]\n',
        'notes/b.md': 'see [[old-name]]\n',
      },
    });

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        admit: async () => ({
          finish: async () => {
            throw new Error('admission ledger closed');
          },
        }),
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [
        { documentPath: 'notes/a.md', rewrites: 1 },
        { documentPath: 'notes/b.md', rewrites: 1 },
      ],
      skipped: [],
    });
    expect(commits.map(({ writes }) => writes.map((w) => w.documentName))).toEqual([
      ['notes/a.md', 'notes/b.md'],
    ]);
  });

  test('a page whose rewrite cannot be computed is skipped as rewrite_failed and the rest are rewritten', async () => {
    const broken = openDocument('see [[old-name]]\n');
    Object.defineProperty(broken, 'store', {
      get() {
        throw new Error('resident state unreadable');
      },
    });
    const { deps } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/a.md': 'see [[old-name]]\n',
        'notes/b.md': 'see [[old-name]]\n',
      },
      resident: new Map([['notes/a.md', broken]]),
    });

    const links = await rewriteStoreRenameReferences(deps, MOVE, [], [], attribution, undefined);

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/b.md', rewrites: 1 }],
      skipped: [{ documentPath: 'notes/a.md', reason: 'rewrite_failed' }],
    });
  });

  test('a linking page whose open copy changed lifetime on its first attempts is rewritten once admitted', async () => {
    const { deps } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });
    let admissions = 0;

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        admit: async () => {
          admissions += 1;
          if (admissions < 3) throw new DocumentAdmissionRefusedError('resident-changed');
          return { finish: async () => {} };
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/a.md', rewrites: 1 }],
      skipped: [],
    });
    expect(admissions).toBe(3);
  });

  test('a linking page whose open copy keeps changing lifetime is reported as changing after four tries alone', async () => {
    const { deps } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });
    let admissions = 0;

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        admit: async () => {
          admissions += 1;
          throw new DocumentAdmissionRefusedError('resident-changed');
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [{ documentPath: 'notes/a.md', reason: 'changing' }],
    });
    expect(admissions).toBe(5);
  });

  test('a linking page held by other work past the admission wait is skipped as changing after one admission', async () => {
    const { deps, commits } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });
    let admissions = 0;

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        admit: async () => {
          admissions += 1;
          throw new DocumentAdmissionRefusedError('busy');
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [{ documentPath: 'notes/a.md', reason: 'changing' }],
    });
    expect([admissions, commits.length]).toEqual([1, 0]);
  });

  test('130 linking pages commit in three chunks', async () => {
    const { deps, commits } = storeDeps({
      pages: { 'new-name.md': '# notes\n', ...linkingPages(130) },
    });

    const links = await rewriteStoreRenameReferences(deps, MOVE, [], [], attribution, undefined);

    expect(links.rewritten).toHaveLength(130);
    expect(links.skipped).toEqual([]);
    expect(commits.map(({ writes }) => writes.length)).toEqual([
      LINK_REWRITE_CHUNK_PAGES,
      LINK_REWRITE_CHUNK_PAGES,
      130 - 2 * LINK_REWRITE_CHUNK_PAGES,
    ]);
  });

  test('storage filling up on the second chunk stops the rewrite with the first chunk committed and nothing thrown', async () => {
    const pages = linkingPages(130);
    const { deps, commits } = storeDeps({ pages: { 'new-name.md': '# notes\n', ...pages } });
    const full = new AgentWriteRefusedError(
      'project-storage-full',
      'This project has run out of storage space',
    );

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        commitStagedWrites: async (commit) => {
          if (commits.length === 1) throw full;
          return deps.commitStagedWrites(commit);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links.rewritten).toEqual(
      Object.keys(pages)
        .slice(0, LINK_REWRITE_CHUNK_PAGES)
        .map((documentPath) => ({ documentPath, rewrites: 1 })),
    );
    expect(links.skipped).toEqual([]);
    expect(links.notRewritten).toEqual({
      reason: 'storage_full',
      message: 'This project has run out of storage space',
    });
    expect(commits.map(({ writes }) => writes.length)).toEqual([LINK_REWRITE_CHUNK_PAGES]);
  });

  test('a page whose single commit fails for an unknown reason is skipped as rewrite_failed and the next page proceeds', async () => {
    const { deps, commits } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/a.md': 'see [[old-name]]\n',
        'notes/b.md': 'see [[old-name]]\n',
      },
    });

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        commitStagedWrites: async (commit) => {
          if (commit.writes.some(({ documentName }) => documentName === 'notes/a.md'))
            throw new Error('append failed');
          return deps.commitStagedWrites(commit);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/b.md', rewrites: 1 }],
      skipped: [{ documentPath: 'notes/a.md', reason: 'rewrite_failed' }],
    });
    expect(commits.map(({ writes }) => writes.map((w) => w.documentName))).toEqual([
      ['notes/b.md'],
    ]);
  });

  test('a linking page whose durable segment refuses the write is skipped as rewrite_failed and the rest are rewritten', async () => {
    const { deps, commits } = storeDeps({
      pages: {
        'new-name.md': '# notes\n',
        'notes/a.md': 'see [[old-name]]\n',
        'notes/b.md': 'see [[old-name]]\n',
      },
    });

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        commitStagedWrites: async (commit) => {
          if (commit.writes.some(({ documentName }) => documentName === 'notes/a.md'))
            throw Object.assign(new Error('durable append refused'), {
              name: SEGMENT_REFUSED_ERROR_NAME,
            });
          return deps.commitStagedWrites(commit);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [{ documentPath: 'notes/b.md', rewrites: 1 }],
      skipped: [{ documentPath: 'notes/a.md', reason: 'rewrite_failed' }],
    });
    expect(commits.map(({ writes }) => writes.map((w) => w.documentName))).toEqual([
      ['notes/b.md'],
    ]);
  });

  test('the write lease moving to another holder stops the rewrite after one commit attempt', async () => {
    const pages = linkingPages(130);
    const { deps } = storeDeps({ pages: { 'new-name.md': '# notes\n', ...pages } });
    let attempts = 0;

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        commitStagedWrites: async () => {
          attempts += 1;
          throw Object.assign(new Error('fence token for lease p moved from 3 to 4'), {
            name: WRITE_LEASE_LOST_ERROR_NAME,
          });
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: {
        reason: 'storage_refused',
        message: 'fence token for lease p moved from 3 to 4',
      },
    });
    expect(attempts).toBe(1);
  });

  test.each([
    {
      where: 'the single commit of its first page',
      outage: (deps: StoreRenameReferenceDeps, commits: StagedWritesCommit[]) => ({
        ...deps,
        commitStagedWrites: async (commit: StagedWritesCommit) => {
          commits.push(commit);
          if (commit.writes.length > 1) throw new Error('append failed');
          throw new AgentWriteRefusedError('project-storage-full', 'no room');
        },
      }),
      message: 'no room',
      replays: ['notes/a.md', 'notes/b.md', 'notes/a.md'],
      commits: [['notes/a.md', 'notes/b.md'], ['notes/a.md']],
    },
    {
      where: 'the restage of its first page',
      outage: (deps: StoreRenameReferenceDeps, commits: StagedWritesCommit[]) => ({
        ...deps,
        commitStagedWrites: async (commit: StagedWritesCommit) => {
          commits.push(commit);
          throw new Error('append failed');
        },
        replayStoredState: async (name: DocumentPath, into: Y.Doc) => {
          if (commits.length > 0)
            throw Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
          return deps.replayStoredState(name, into);
        },
      }),
      message: 'database or disk is full',
      replays: ['notes/a.md', 'notes/b.md'],
      commits: [['notes/a.md', 'notes/b.md']],
    },
  ])(
    'storage filling up during $where after a chunk failed page by page stops the rewrite before the next page',
    async ({ outage, message, replays, commits: expectedCommits }) => {
      const { deps, replayed } = storeDeps({
        pages: {
          'new-name.md': '# notes\n',
          'notes/a.md': 'see [[old-name]]\n',
          'notes/b.md': 'see [[old-name]]\n',
        },
      });
      const commits: StagedWritesCommit[] = [];

      const links = await rewriteStoreRenameReferences(
        outage(deps, commits),
        MOVE,
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({
        rewritten: [],
        skipped: [],
        notRewritten: { reason: 'storage_full', message },
      });
      expect(replayed).toEqual(replays);
      expect(commits.map(({ writes }) => writes.map((w) => w.documentName))).toEqual(
        expectedCommits,
      );
    },
  );

  test('brain access refused during the rewrite stops it as access_refused carrying the refusal', async () => {
    const { deps } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });
    const denied = new Error('project access changed');
    const authority = {
      assertCurrent() {
        throw denied;
      },
    };

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        commitStagedWrites: async (commit) => {
          commit.authority?.assertCurrent();
          return deps.commitStagedWrites(commit);
        },
      },
      MOVE,
      [],
      [],
      attribution,
      authority,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'access_refused', refusal: denied },
    });
  });

  test('an after-commit count over the limit reports links not rewritten without reading a page', async () => {
    const reads: number[] = [];
    const reader: RenameCandidateReader = async () => ({
      linkIndex: 'complete',
      referrers: { docs: 101, bytes: 1 },
      unindexed: { docs: 0, bytes: 0 },
      async *read() {
        reads.push(1);
        yield [];
      },
    });
    const { deps, replayed, commits } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });

    const links = await rewriteStoreRenameReferences(
      { ...deps, fencedCandidates: reader },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'too_many_linking_documents', cap: 100 },
    });
    expect([reads, replayed, commits]).toEqual([[], [], []]);
  });

  test('a candidate read that throws after the commit is reported as failed, not thrown', async () => {
    const { deps } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });

    const links = await rewriteStoreRenameReferences(
      {
        ...deps,
        readStoredHeads: async () => {
          throw new Error('storage went away');
        },
      },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'failed', message: 'storage went away' },
    });
  });

  test('a candidate read that finds the database full after the commit reports storage_full', async () => {
    const full = Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' });
    const reader: RenameCandidateReader = async () => ({
      linkIndex: 'complete',
      referrers: { docs: 1, bytes: 1 },
      unindexed: { docs: 0, bytes: 0 },
      read: () => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(full) }) }),
    });
    const { deps, commits } = storeDeps({
      pages: { 'new-name.md': '# notes\n', 'notes/a.md': 'see [[old-name]]\n' },
    });

    const links = await rewriteStoreRenameReferences(
      { ...deps, fencedCandidates: reader },
      MOVE,
      [],
      [],
      attribution,
      undefined,
    );

    expect(links).toEqual({
      rewritten: [],
      skipped: [],
      notRewritten: { reason: 'storage_full', message: 'database or disk is full' },
    });
    expect(commits).toEqual([]);
  });

  test.each([
    {
      outage: 'a write lease that moved to another holder',
      error: Object.assign(new Error('fence moved'), { name: WRITE_LEASE_LOST_ERROR_NAME }),
    },
    {
      outage: 'a closed database connection',
      error: new Error('database connection is not open'),
    },
  ])(
    '$outage while reading a linking page stops the rewrite after that one read',
    async ({ error }) => {
      const { deps, commits } = storeDeps({
        pages: {
          'new-name.md': '# notes\n',
          'notes/a.md': 'see [[old-name]]\n',
          'notes/b.md': 'see [[old-name]]\n',
          'notes/c.md': 'see [[old-name]]\n',
        },
      });
      const reads: string[] = [];

      const links = await rewriteStoreRenameReferences(
        {
          ...deps,
          replayStoredState: async (name) => {
            reads.push(name);
            throw error;
          },
        },
        MOVE,
        [],
        [],
        attribution,
        undefined,
      );

      expect(links).toEqual({
        rewritten: [],
        skipped: [],
        notRewritten: { reason: 'storage_refused', message: error.message },
      });
      expect(reads).toEqual(['notes/a.md']);
      expect(commits).toEqual([]);
    },
  );

  test.each([
    {
      failure: 'a stale staged write',
      error: new StaleStagedWriteError(),
      verdict: { kind: 'retry' },
    },
    {
      failure: 'a page held by other work past the admission wait',
      error: new DocumentAdmissionRefusedError('busy'),
      verdict: { kind: 'skip', reason: 'changing' },
    },
    {
      failure: 'a page whose bridge had not settled',
      error: new DocumentAdmissionRefusedError('dirty'),
      verdict: { kind: 'retry' },
    },
    {
      failure: 'a page whose open copy changed lifetime',
      error: new DocumentAdmissionRefusedError('resident-changed'),
      verdict: { kind: 'retry' },
    },
    {
      failure: 'a page recovering an unsettled change',
      error: new DocumentAdmissionRefusedError('recovery-required'),
      verdict: { kind: 'skip', reason: 'unreadable' },
    },
    {
      failure: 'a page whose document is unavailable',
      error: new DocumentAdmissionRefusedError('unavailable'),
      verdict: { kind: 'skip', reason: 'unreadable' },
    },

    {
      failure: 'a project out of storage',
      error: new AgentWriteRefusedError('project-storage-full', 'no room'),
      verdict: { kind: 'stop', stop: { reason: 'storage_full', message: 'no room' } },
    },
    {
      failure: 'saves refused for storage',
      error: new StorageFullRefusedError(new Error('full')),
      verdict: {
        kind: 'stop',
        stop: { reason: 'storage_full', message: 'storage is full, so the change was not saved' },
      },
    },
    {
      failure: 'a refused durable segment',
      error: Object.assign(new Error('segment refused'), { name: SEGMENT_REFUSED_ERROR_NAME }),
      verdict: { kind: 'skip', reason: 'rewrite_failed' },
    },
    {
      failure: 'a write lease that moved to another holder',
      error: Object.assign(new Error('fence moved'), { name: WRITE_LEASE_LOST_ERROR_NAME }),
      verdict: { kind: 'stop', stop: { reason: 'storage_refused', message: 'fence moved' } },
    },
    {
      failure: 'a project database that stayed busy',
      error: Object.assign(new Error('write lock not acquired'), { code: 'CLOUD_DB_BUSY' }),
      verdict: {
        kind: 'stop',
        stop: { reason: 'storage_refused', message: 'write lock not acquired' },
      },
    },
    {
      failure: 'a database handle this process can no longer write through',
      error: Object.assign(new Error('aborted'), { code: 'SQLITE_ABORT' }),
      verdict: { kind: 'stop', stop: { reason: 'storage_refused', message: 'aborted' } },
    },
    {
      failure: 'a closed database connection',
      error: new Error('database connection is not open'),
      verdict: {
        kind: 'stop',
        stop: { reason: 'storage_refused', message: 'database connection is not open' },
      },
    },
    {
      failure: 'a database with no room left, wrapped as the cause of the append failure',
      error: new Error('append failed', {
        cause: Object.assign(new Error('database or disk is full'), { code: 'SQLITE_FULL' }),
      }),
      verdict: { kind: 'stop', stop: { reason: 'storage_full', message: 'append failed' } },
    },
    {
      failure: 'a bound request without authority',
      error: new MissingBrainActionAuthorityError(),
      verdict: {
        kind: 'stop',
        stop: { reason: 'failed', message: 'Bound project mutation is missing action authority' },
      },
    },
    {
      failure: 'anything else',
      error: new Error('boom'),
      verdict: { kind: 'skip', reason: 'rewrite_failed' },
    },
  ])('$failure classifies as $verdict', ({ error, verdict }) => {
    expect(classifyPageFailure(error)).toEqual(verdict);
  });

  test('a recorded access refusal classifies as access_refused before any other class', () => {
    const denied = new StaleStagedWriteError();

    expect(classifyPageFailure(denied, (error) => error === denied)).toEqual({
      kind: 'stop',
      stop: { reason: 'access_refused', refusal: denied },
    });
  });
});

describe('pages that link to a moved code, config or data file', () => {
  const LINKING_PAGE = [
    '[c](config.yaml)',
    '[[config.yaml]]',
    '![[data.json]]',
    '<File src="report.csv" />',
    '',
  ].join('\n');

  test('each link is rewritten once and keeps its file form', () => {
    const moves = new Map([
      ['config.yaml', 'settings.yaml'],
      ['data.json', 'rows.json'],
      ['report.csv', 'summary.csv'],
    ]);
    const rewrite = referenceRewriter(
      createWikiRenameContext(['page.md', ...moves.keys()], moves),
      [],
      [],
      [],
      new Set(moves.keys()),
    );

    expect(rewrite(LINKING_PAGE, 'page.md', 'page.md')).toEqual({
      markdown: [
        '[c](settings.yaml)',
        '[[settings.yaml]]',
        '![[rows.json]]',
        '<File src="summary.csv" />',
        '',
      ].join('\n'),
      rewrites: 4,
    });
  });

  test('a folder move carrying a page and a code file keeps the link between them and rewrites links from outside', () => {
    const moves = new Map([
      ['docs/page.md', 'archive/page.md'],
      ['docs/config.yaml', 'archive/config.yaml'],
    ]);
    const rewrite = referenceRewriter(
      createWikiRenameContext(['docs/page.md', 'docs/config.yaml', 'home.md'], moves),
      [],
      [],
      [],
      new Set(['docs/config.yaml']),
    );

    expect(rewrite('[c](config.yaml)\n', 'docs/page.md', 'archive/page.md')).toEqual({
      markdown: '[c](config.yaml)\n',
      rewrites: 0,
    });
    expect(rewrite('[c](docs/config.yaml)\n', 'home.md', 'home.md')).toEqual({
      markdown: '[c](archive/config.yaml)\n',
      rewrites: 1,
    });
  });

  test('a folder-sync preview of a code file rename lists the linking page and its file-form rewrite', async () => {
    const { deps } = storeDeps({
      pages: { 'page.md': '[c](config.yaml) and [[config.yaml]]\n' },
      names: ['page.md', 'config.yaml'],
    });
    const preview = await previewStoreRenameReferences(
      { ...deps, textDocumentNames: () => [storedDocumentPath('config.yaml')] },
      { from: 'config.yaml' as DocumentPath, to: 'settings.yaml' as DocumentPath },
    );

    expect(preview.candidates).toEqual(['page.md']);
    expect(
      preview.rewrite('[c](config.yaml) and [[config.yaml]]\n', 'page.md' as DocumentPath),
    ).toEqual({
      markdown: '[c](settings.yaml) and [[settings.yaml]]\n',
      rewrites: 2,
    });
  });

  test('a renamed page with the same name as a code file is still rewritten as a page', () => {
    const moves = new Map([['notes.md', 'journal.md']]);
    const rewrite = referenceRewriter(
      createWikiRenameContext(['notes.md', 'home.md'], moves),
      [],
      [],
      [],
      new Set(['config.yaml']),
    );

    expect(rewrite('[n](notes.md) [[notes]]\n', 'home.md', 'home.md').markdown).toBe(
      '[n](journal.md) [[journal|notes]]\n',
    );
  });
});

describe('pages that link to a page that became a text document', () => {
  const rewriterFor = (
    from: string,
    to: string,
    filePaths: readonly string[] = [],
    renamedAssets: readonly { fromPath: string; toPath: string }[] = [],
  ) =>
    referenceRewriter(
      createWikiRenameContext([from, 'notes/home.md', 'other/x.md'], new Map([[from, to]])),
      renamedAssets,
      [],
      filePaths,
      new Set([from]),
    );

  test('every page-form link names the text document, from the same folder and from another', () => {
    const rewrite = rewriterFor('notes/page.md', 'notes/page.txt');

    expect(
      rewrite(
        '[n](page.md) [x](page.mdx) [[page]] [[page.md]] [o](page)\n',
        'notes/home.md',
        'notes/home.md',
      ).markdown,
    ).toBe('[n](page.txt) [x](page.txt) [[page.txt]] [[page.txt]] [o](page.txt)\n');
    expect(
      rewrite('[a](../notes/page.md) [b](/notes/page.mdx)\n', 'other/x.md', 'other/x.md').markdown,
    ).toBe('[a](../notes/page.txt) [b](/notes/page.txt)\n');
  });

  test('a stored file at the text document name plus .md keeps its links', () => {
    const rewrite = rewriterFor('skills/s/README.mdx', 'skills/s/README.txt', [
      'skills/s/README.md',
    ]);

    expect(
      rewrite(
        '[c](../skills/s/README.md) [t](../skills/s/README)\n',
        'notes/home.md',
        'notes/home.md',
      ).markdown,
    ).toBe('[c](../skills/s/README.md) [t](../skills/s/README.txt)\n');
  });

  test('a stored file at the text document name plus .md moved in the same operation keeps its own move', () => {
    const rewrite = rewriterFor(
      'skills/s/README.mdx',
      'skills/s/README.txt',
      ['skills/s/README.md'],
      [{ fromPath: 'skills/s/README.md', toPath: 'skills/t/README.md' }],
    );

    expect(
      rewrite(
        '[c](../skills/s/README.md) [t](../skills/s/README)\n',
        'notes/home.md',
        'notes/home.md',
      ).markdown,
    ).toBe('[c](../skills/t/README.md) [t](../skills/s/README.txt)\n');
  });

  test('a renamed text document leaves links to the same-stem page beside it alone', () => {
    const rewrite = referenceRewriter(
      createWikiRenameContext(
        ['notes/README', 'notes/README.md', 'notes/home.md'],
        new Map([['notes/README', 'notes/notes.txt']]),
      ),
      [],
      [],
      [],
      new Set(['notes/README']),
    );

    expect(
      rewrite('[g](README.md) [[README.md]] [t](README)\n', 'notes/home.md', 'notes/home.md')
        .markdown,
    ).toBe('[g](README.md) [[README.md]] [t](notes.txt)\n');
  });

  test('a renamed text document leaves links to a case-variant same-stem page beside it alone', () => {
    const rewrite = referenceRewriter(
      createWikiRenameContext(
        ['notes/README', 'notes/Readme.md', 'notes/home.md'],
        new Map([['notes/README', 'notes/notes.txt']]),
      ),
      [],
      [],
      [],
      new Set(['notes/README']),
    );

    expect(
      rewrite('[[notes/README.md]] [t](README)\n', 'notes/home.md', 'notes/home.md').markdown,
    ).toBe('[[notes/README.md]] [t](notes.txt)\n');
  });

  test('a rename from a page to a text document rewrites the links that named the page', async () => {
    const { deps, commits } = storeDeps({
      pages: { 'notes/home.md': '[n](page.md) [[page]]\n' },
      names: ['notes/home.md', 'notes/page.txt'],
    });

    await rewriteStoreRenameReferences(
      { ...deps, textDocumentNames: () => [storedDocumentPath('notes/page.txt')] },
      [
        {
          id: parseDocId('notes/page.md'),
          from: storedDocumentPath('notes/page.md'),
          to: storedDocumentPath('notes/page.txt'),
        },
      ],
      [],
      [],
      attribution,
      undefined,
    );

    expect(
      commits.flatMap(({ linkRewrite }) => linkRewrite?.rewritten.map(({ markdown }) => markdown)),
    ).toEqual(['[n](page.txt) [[page.txt]]\n']);
  });
});

describe('a skill entry page moved out of its bundle', () => {
  test('its bundle-relative links follow it to the new folder in the form they were written', async () => {
    const skill = 'Read [[references/style]] and [the style](references/style.md) first.\n';
    const { deps, commits } = storeDeps({
      pages: {
        'notes/writer.md': skill,
        '.agents/skills/writer/references/style.md': '# Style\n',
      },
    });

    await rewriteStoreRenameReferences(
      deps,
      [
        {
          id: parseDocId('.agents/skills/writer/SKILL.md'),
          from: storedDocumentPath('.agents/skills/writer/SKILL.md'),
          to: storedDocumentPath('notes/writer.md'),
        },
      ],
      [],
      [],
      attribution,
      undefined,
    );

    expect(
      commits.flatMap(({ linkRewrite }) => linkRewrite?.rewritten.map(({ markdown }) => markdown)),
    ).toEqual([
      'Read [[.agents/skills/writer/references/style|references/style]] and [the style](../.agents/skills/writer/references/style.md) first.\n',
    ]);
  });
});
