import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test } from 'vitest';
import { deferredWriteLinkAdvisory } from '../link-advisory-policy.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { HistoryReadRefusal, StoredTextAt } from '../storage/providers.ts';
import { textDigest } from './crdt-fs.ts';
import type { FindMentions } from './exec-backlinks.ts';
import {
  type AdviseDocument,
  buildExecReport,
  linkTargetsKey,
  type MovesReport,
} from './exec-report.ts';

const VERSION = { epoch: 'e', seq: 1 };

const FILES = {
  folderGraph: () => [{ path: '' }],
  catalogSnapshot: () => [
    { path: storedDocumentPath('plan.md') },
    { path: storedDocumentPath('note.md') },
  ],
};
const LINKED_AGAINST_FILES = linkTargetsKey(FILES);

function ledger(pages: Record<string, string>) {
  const replayed: string[] = [];
  return {
    replayed,
    readStoredTextAt: async (name: DocumentPath) => {
      replayed.push(name);
      const content = pages[name];
      if (content === undefined) return { ok: false as const, reason: 'not-found' as const };
      return { ok: true as const, content, version: VERSION };
    },
  };
}

const clean: AdviseDocument = async () => ({ warnings: [], brokenLinks: [] });

function moveRequest(moves: readonly { from: string; to: string }[]) {
  return {
    reads: [],
    documents: [],
    committed: [],
    adviseReads: false,
    renamedFolders: [],
    movedDocs: moves.map((move) => ({
      from: storedDocumentPath(move.from),
      to: storedDocumentPath(move.to),
    })),
  };
}

const referrer = (
  documentPath: DocumentPath,
  content: string,
): NonNullable<Awaited<ReturnType<FindMentions>>>[number] => ({
  documentPath,
  path: documentPath,
  content,
});

describe('buildExecReport on reads', () => {
  test('a code file read lists the pages that link to it, as a page read does', async () => {
    const asked: string[][] = [];
    const report = await buildExecReport(
      {
        ledger: ledger({ 'notes.md': '# Notes\n\n[[src/app.ts]]\n' }),
        advise: clean,
        backlinks: async (targets) => {
          asked.push([...targets]);
          return new Map(
            targets.map((target) => [target, target === 'src/app.ts' ? ['notes.md'] : []]),
          );
        },
      },
      {
        reads: [
          { path: 'notes.md', documentPath: storedDocumentPath('notes.md'), version: VERSION },
          { path: 'src/app.ts', documentPath: storedDocumentPath('src/app.ts'), version: VERSION },
        ],
        documents: [],
        committed: [],
        adviseReads: false,
        renamedFolders: [],
        movedDocs: [],
      },
    );

    expect(asked).toEqual([['notes.md', 'src/app.ts']]);
    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'notes.md', title: 'Notes', backlinkCount: 0 }),
      {
        path: 'src/app.ts',
        docName: 'src/app.ts',
        version: expect.any(String),
        backlinkCount: 1,
        backlinks: ['notes.md'],
      },
    ]);
  });

  test('a read of a page with no history yet still reports the version a later write passes as its base', async () => {
    const report = await buildExecReport(
      { ledger: ledger({ 'empty.md': '', 'notes.md': '# Notes\n' }), advise: clean },
      {
        reads: [
          {
            path: 'empty.md',
            documentPath: storedDocumentPath('empty.md'),
            version: { epoch: 'e', seq: 0 },
          },
          { path: 'notes.md', documentPath: storedDocumentPath('notes.md'), version: VERSION },
        ],
        documents: [],
        committed: [],
        adviseReads: false,
        renamedFolders: [],
        movedDocs: [],
      },
    );

    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'empty.md', docName: 'empty', version: 'e.0' }),
      expect.objectContaining({ path: 'notes.md', version: 'e.1' }),
    ]);
  });
});

describe('buildExecReport on a move', () => {
  test('a referrer the move relinked is checked as relinked, so its fixed link is not reported', async () => {
    const report = await buildExecReport(
      {
        ledger: ledger({
          'xb/note.md': '# Note\n',
          'xa/other.md': 'Back to [note](../xb/note.md).\n',
        }),
        advise: async (_documentPath, source) => ({
          warnings: [],
          brokenLinks: source.includes('](note.md)')
            ? [{ href: 'note.md', resolvedTo: 'xa/note', reason: 'no_such_document' }]
            : [],
        }),
        mentions: async () => [
          referrer(storedDocumentPath('xa/other.md'), 'Back to [note](note.md).\n'),
        ],
      },
      {
        ...moveRequest([{ from: 'xa/note.md', to: 'xb/note.md' }]),
        relinked: [storedDocumentPath('xa/other.md')],
      },
    );

    expect(report.advisories).toEqual([]);
  });

  test('a referrer whose link check was deferred carries the deferral, not a clean result', async () => {
    const report = await buildExecReport(
      {
        ledger: ledger({ 'xb/note.md': '# Note\n' }),
        advise: async (documentPath) =>
          documentPath === 'xa/other.md'
            ? {
                ...deferredWriteLinkAdvisory().links,
                warnings: deferredWriteLinkAdvisory().warnings,
              }
            : { warnings: [], brokenLinks: [] },
        mentions: async () => [
          referrer(storedDocumentPath('xa/other.md'), 'Back to [note](note.md).\n'),
        ],
      },
      moveRequest([{ from: 'xa/note.md', to: 'xb/note.md' }]),
    );

    expect(report.advisories).toEqual([
      {
        path: 'xa/other.md',
        brokenLinks: [],
        warnings: [expect.objectContaining({ kind: 'link_check_deferred' })],
      },
    ]);
  });

  test('a page that only mentions or wiki-links the moved name spends none of the validation budget', async () => {
    const advised: string[] = [];
    const report = await buildExecReport(
      {
        ledger: ledger({ 'xb/note.md': '# Note\n' }),
        advise: async (documentPath, source) => {
          advised.push(documentPath);
          return clean(documentPath, source);
        },
        mentions: async () => [
          referrer(storedDocumentPath('far.md'), 'A note on nothing.\n'),
          referrer(storedDocumentPath('xa/wiki.md'), 'Back to [[xa/note]].\n'),
        ],
      },
      moveRequest([{ from: 'xa/note.md', to: 'xb/note.md' }]),
    );

    expect(advised).toEqual(['xb/note.md']);
    expect(report.unvalidatedPaths).toEqual([]);
  });

  test('five pages whose names mix & with a space are all searched for linking pages within the per-call search limit', async () => {
    const moves = [1, 2, 3, 4, 5].map((index) => ({
      from: `R&D plan ${index}.md`,
      to: `arc/R&D plan ${index}.md`,
    }));
    const searchedRoots: string[][] = [];

    const report = await buildExecReport(
      {
        ledger: ledger(Object.fromEntries(moves.map((move) => [move.to, '# Plan\n']))),
        advise: clean,
        mentions: async (roots) => {
          searchedRoots.push([...roots]);
          return [];
        },
      },
      moveRequest(moves),
    );

    expect(searchedRoots).toEqual([
      ['R&D plan 1', 'R&D plan 2', 'R&D plan 3', 'R&D plan 4', 'R&D plan 5'],
    ]);
    expect(report.unsearchedMoves).toEqual([]);
  });

  test('moved pages past the validation budget are listed unchecked without replaying them', async () => {
    const moves = Array.from({ length: 52 }, (_, index) => ({
      from: `a/p${index}.md`,
      to: `b/p${index}.md`,
    }));
    const pages = Object.fromEntries(moves.map((move) => [move.to, '# P\n']));
    const replaying = ledger(pages);

    const report = await buildExecReport({ ledger: replaying, advise: clean }, moveRequest(moves));

    expect(replaying.replayed).toHaveLength(50);
    expect(report.unvalidatedPaths).toEqual(['b/p50.md', 'b/p51.md']);
    expect(new Set(report.unsearchedMoves.map((move) => move.cause))).toEqual(
      new Set(['search-unavailable']),
    );
  });

  test('a moved page whose own check throws is listed unchecked and the other moved pages are still checked', async () => {
    const report = await buildExecReport(
      {
        ledger: ledger({ 'xb/bad.md': '# Bad\n', 'xb/good.md': '# Good\n\n[gone](gone.md)\n' }),
        advise: async (documentPath) => {
          if (documentPath === 'xb/bad.md') throw new Error('storage unavailable');
          return {
            warnings: [],
            brokenLinks: [{ href: 'gone.md', resolvedTo: 'xb/gone', reason: 'no_such_document' }],
          };
        },
        mentions: async () => [],
      },
      moveRequest([
        { from: 'xa/bad.md', to: 'xb/bad.md' },
        { from: 'xa/good.md', to: 'xb/good.md' },
      ]),
    );

    expect(report.failure).toBeUndefined();
    expect(report.unvalidatedPaths).toEqual([]);
    expect(report.failedMoveChecks).toEqual(['xb/bad.md']);
    expect(report.advisories.map((entry) => entry.path)).toEqual(['xb/good.md']);
    expect(report.unsearchedMoves).toEqual([]);
  });

  test('a failed referrer search degrades only the move step and names the unsearched pages', async () => {
    const report = await buildExecReport(
      {
        ledger: ledger({ 'xb/note.md': '# Note\n\n[gone](gone.md)\n' }),
        advise: async () => ({
          warnings: [],
          brokenLinks: [{ href: 'gone.md', resolvedTo: 'xb/gone', reason: 'no_such_document' }],
        }),
        mentions: async () => {
          throw new Error('search unavailable');
        },
      },
      moveRequest([{ from: 'xa/note.md', to: 'xb/note.md' }]),
    );

    expect(report.failure).toBeUndefined();
    expect(report.unsearchedMoves).toEqual([
      { from: 'xa/note.md', root: 'xa/note', cause: 'search-unavailable' },
    ]);
    expect(report.advisories).toEqual([
      {
        path: 'xb/note.md',
        warnings: [],
        brokenLinks: [{ href: 'gone.md', resolvedTo: 'xb/gone', reason: 'no_such_document' }],
      },
    ]);
  });

  test('a failed referrer search logs no folder or page name', async () => {
    const warnings: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => {},
      warn: (data) => warnings.push(data),
      info: () => {},
      debug: () => {},
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });

    await buildExecReport(
      {
        ledger: ledger({ 'Archive/note.md': '# Note\n' }),
        advise: clean,
        mentions: async () => {
          throw new Error('search unavailable');
        },
      },
      moveRequest([{ from: 'Customers/Acme/note.md', to: 'Archive/note.md' }]),
    );

    expect(warnings).toEqual(expect.arrayContaining([expect.objectContaining({ movedPages: 1 })]));
    expect(JSON.stringify(warnings)).not.toMatch(/Customers|Acme/);
  });
});

describe('buildExecReport when the store refuses to replay a version it checks', () => {
  const refusals = [
    { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
    { ok: false, reason: 'version-unreadable', cause: 'gap' },
    { ok: false, reason: 'version-unreadable', cause: 'digest' },
  ] satisfies readonly HistoryReadRefusal[];

  const refusing = (outcome: Exclude<StoredTextAt, { readonly ok: true }>) => {
    const replayed: DocumentPath[] = [];
    return {
      replayed,
      readStoredTextAt: async (name: DocumentPath) => {
        replayed.push(name);
        return outcome;
      },
    };
  };

  const checks = {
    'a page it wrote': {
      reads: [],
      documents: [
        {
          path: storedDocumentPath('plan.md'),
          documentPath: storedDocumentPath('plan.md'),
          baseVersion: VERSION,
          text: 'plan',
          bytes: 4,
          digest: 'd',
        },
      ],
      committed: [{ documentName: storedDocumentPath('plan.md'), version: VERSION }],
      adviseReads: false,
      movedDocs: [],
      renamedFolders: [],
    },
    'a page it read': {
      reads: [{ path: 'plan.md', documentPath: storedDocumentPath('plan.md'), version: VERSION }],
      documents: [],
      committed: [],
      adviseReads: true,
      movedDocs: [],
      renamedFolders: [],
    },
    'a page it moved': {
      ...moveRequest([{ from: 'old/plan.md', to: 'plan.md' }]),
    },
  };

  test.each(
    Object.entries(checks).flatMap(([check, request]) =>
      refusals.map((refusal) => ({ check, request, refusal })),
    ),
  )(
    'lists $check as refused when the replay is $refusal.reason ($refusal.cause)',
    async ({ request, refusal }) => {
      const store = refusing(refusal);
      const report = await buildExecReport({ ledger: store, advise: clean }, request);

      expect(report.refusedReplays).toEqual([{ path: 'plan.md', reason: refusal.reason }]);
      expect(report.advisories).toEqual([]);
      expect(report.unvalidatedPaths).toEqual([]);
      expect(store.replayed).toEqual(['plan.md']);
    },
  );

  test('does not list a page it only read as refused when reads are not advised', async () => {
    const store = refusing(refusals[1]);
    const report = await buildExecReport(
      { ledger: store, advise: clean },
      { ...checks['a page it read'], adviseReads: false },
    );

    expect(report.refusedReplays).toEqual([]);
    expect(store.replayed).toEqual(['plan.md']);
  });

  test.each(Object.keys(checks))('stays silent about %s when it is not found', async (check) => {
    const report = await buildExecReport(
      { ledger: refusing({ ok: false, reason: 'not-found' }), advise: clean },
      checks[check as keyof typeof checks],
    );

    expect(report.refusedReplays).toEqual([]);
    expect(report.advisories).toEqual([]);
  });
});

describe('buildExecReport with the advisories an exec runner linted', () => {
  const written = '# Plan\n\nSee [gone](gone.md).\n';
  const runnerFound = {
    warnings: deferredWriteLinkAdvisory().warnings,
    brokenLinks: [{ href: 'gone.md', resolvedTo: 'gone', reason: 'no_such_document' as const }],
  };

  function writtenPage(base: { readonly epoch: string; readonly seq: number } | undefined) {
    return {
      path: storedDocumentPath('plan.md'),
      text: written,
      bytes: written.length,
      digest: textDigest(written),
      ...(base === undefined
        ? { documentPath: undefined, baseVersion: undefined }
        : { documentPath: storedDocumentPath('plan.md'), baseVersion: base }),
    };
  }

  function runnerRequest(
    base: { readonly epoch: string; readonly seq: number } | undefined,
    committedSeq: number,
    writes = [{ path: 'plan.md', digest: textDigest(written), advisories: runnerFound }],
  ) {
    return {
      reads: [],
      documents: [writtenPage(base)],
      committed: [
        { documentName: storedDocumentPath('plan.md'), version: { epoch: 'e', seq: committedSeq } },
      ],
      adviseReads: false,
      movedDocs: [],
      renamedFolders: [],
      runner: { writes, reads: [], linkTargetsKey: LINKED_AGAINST_FILES },
    };
  }

  function lintingOnMain() {
    const linted: string[] = [];
    const advise: AdviseDocument = async (_documentPath, source) => {
      linted.push(source);
      return { warnings: [], brokenLinks: [] };
    };
    return { linted, advise };
  }

  test('a page that landed exactly as the runner wrote it reports the runner advisories without replaying or linting on main', async () => {
    const store = ledger({ 'plan.md': 'never replayed\n' });
    const main = lintingOnMain();

    const report = await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      runnerRequest({ epoch: 'e', seq: 4 }, 5),
    );

    expect(report.advisories).toEqual([{ path: 'plan.md', ...runnerFound }]);
    expect(store.replayed).toEqual([]);
    expect(main.linted).toEqual([]);
  });

  test('a page the exec created reports the runner advisories without replaying or linting on main', async () => {
    const store = ledger({ 'plan.md': 'never replayed\n' });
    const main = lintingOnMain();

    const report = await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      runnerRequest(undefined, 1),
    );

    expect(report.advisories).toEqual([{ path: 'plan.md', ...runnerFound }]);
    expect(store.replayed).toEqual([]);
    expect(main.linted).toEqual([]);
  });

  test('a page another edit merged into is replayed and linted on main with the merged text', async () => {
    const merged = `${written}A concurrent line.\n`;
    const store = ledger({ 'plan.md': merged });
    const main = lintingOnMain();

    const report = await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      runnerRequest({ epoch: 'e', seq: 4 }, 6),
    );

    expect(store.replayed).toEqual(['plan.md']);
    expect(main.linted).toEqual([merged]);
    expect(report.advisories).toEqual([
      {
        path: 'plan.md',
        brokenLinks: [],
        warnings: [expect.objectContaining({ kind: 'content_divergence' })],
      },
    ]);
  });

  test.each([
    { landing: 'one past its base under another epoch', base: { epoch: 'old', seq: 4 }, seq: 5 },
    { landing: 'as a new page above its first version', base: undefined, seq: 2 },
  ])(
    'a page committed $landing is replayed and linted on main with the committed text',
    async ({ base, seq }) => {
      const committed = `${written}A concurrent line.\n`;
      const store = ledger({ 'plan.md': committed });
      const main = lintingOnMain();

      const report = await buildExecReport(
        { ledger: store, advise: main.advise, linkTargets: FILES },
        runnerRequest(base, seq),
      );

      expect(store.replayed).toEqual(['plan.md']);
      expect(main.linted).toEqual([committed]);
      expect(report.advisories).toEqual([
        {
          path: 'plan.md',
          brokenLinks: [],
          warnings: [expect.objectContaining({ kind: 'content_divergence' })],
        },
      ]);
    },
  );

  test('a page the runner did not lint is linted on main from the text it wrote', async () => {
    const store = ledger({ 'plan.md': 'never replayed\n' });
    const main = lintingOnMain();

    await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      runnerRequest({ epoch: 'e', seq: 4 }, 5, []),
    );

    expect(store.replayed).toEqual([]);
    expect(main.linted).toEqual([written]);
  });

  test('an advisory the runner tagged with other text is not trusted', async () => {
    const store = ledger({ 'plan.md': 'never replayed\n' });
    const main = lintingOnMain();

    const report = await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      runnerRequest({ epoch: 'e', seq: 4 }, 5, [
        { path: 'plan.md', digest: textDigest('other'), advisories: runnerFound },
      ]),
    );

    expect(main.linted).toEqual([written]);
    expect(report.advisories).toEqual([{ path: 'plan.md', warnings: [], brokenLinks: [] }]);
  });

  test('a page a move relinked after the runner linted it is linted on main from its relinked text', async () => {
    const relinkedText = '# Plan\n\nSee [gone](moved/gone.md).\n';
    const store = ledger({ 'plan.md': relinkedText });
    const main = lintingOnMain();

    const report = await buildExecReport(
      { ledger: store, advise: main.advise, linkTargets: FILES },
      { ...runnerRequest({ epoch: 'e', seq: 4 }, 5), relinked: [storedDocumentPath('plan.md')] },
    );

    expect(main.linted).toEqual([relinkedText]);
    expect(report.advisories).toEqual([{ path: 'plan.md', warnings: [], brokenLinks: [] }]);
  });

  test('a page a move relinked whose stored head is refused is listed as refused, not advised from the text it wrote', async () => {
    const main = lintingOnMain();
    const refused: StoredTextAt = {
      ok: false,
      reason: 'unavailable',
      cause: 'archive-unreachable',
    };

    const report = await buildExecReport(
      {
        ledger: { readStoredTextAt: async () => refused },
        advise: main.advise,
        linkTargets: FILES,
      },
      { ...runnerRequest({ epoch: 'e', seq: 4 }, 5), relinked: [storedDocumentPath('plan.md')] },
    );

    expect(report.refusedReplays).toEqual([{ path: 'plan.md', reason: 'unavailable' }]);
    expect(report.advisories).toEqual([]);
    expect(main.linted).toEqual([]);
  });

  test('an exec that ran on main lints a page that landed unmerged from the text it wrote, without replaying it', async () => {
    const store = ledger({ 'plan.md': 'never replayed\n' });
    const main = lintingOnMain();
    const { runner: _ignored, ...onMain } = runnerRequest({ epoch: 'e', seq: 4 }, 5);

    await buildExecReport({ ledger: store, advise: main.advise, linkTargets: FILES }, onMain);

    expect(store.replayed).toEqual([]);
    expect(main.linted).toEqual([written]);
  });

  test('an exec that ran on main replays a page another edit merged into', async () => {
    const store = ledger({ 'plan.md': written });
    const main = lintingOnMain();
    const { runner: _ignored, ...onMain } = runnerRequest({ epoch: 'e', seq: 4 }, 6);

    await buildExecReport({ ledger: store, advise: main.advise, linkTargets: FILES }, onMain);

    expect(store.replayed).toEqual(['plan.md']);
    expect(main.linted).toEqual([written]);
  });
});

describe('buildExecReport writing a page larger than the validation budget', () => {
  test('lists that page unchecked and still reports the broken links of the pages written after it', async () => {
    const created = (path: string, text: string) => ({
      path: storedDocumentPath(path),
      text,
      bytes: text.length,
      digest: textDigest(text),
      documentPath: undefined,
      baseVersion: undefined,
    });
    const large = `# Generated\n\n${'x'.repeat(300 * 1024)}\n`;
    const small = '# Note\n\nSee [gone](gone.md).\n';
    const gone = { href: 'gone.md', resolvedTo: 'gone', reason: 'no_such_document' as const };
    const advise: AdviseDocument = async (_documentPath, source) => ({
      warnings: [],
      brokenLinks: source.includes('](gone.md)') ? [gone] : [],
    });

    const report = await buildExecReport(
      { ledger: ledger({}), advise },
      {
        reads: [],
        documents: [created('generated.md', large), created('note.md', small)],
        committed: [
          { documentName: storedDocumentPath('generated.md'), version: VERSION },
          { documentName: storedDocumentPath('note.md'), version: VERSION },
        ],
        adviseReads: false,
        movedDocs: [],
        renamedFolders: [],
      },
    );

    expect(report.unvalidatedPaths).toEqual(['generated.md']);
    expect(report.advisories).toEqual([
      { path: 'generated.md', warnings: [], brokenLinks: [] },
      { path: 'note.md', warnings: [], brokenLinks: [gone] },
    ]);
  });
});

describe('buildExecReport reading pages after the validation budget bytes are spent', () => {
  test('replays no more read pages than the validation budget counts', async () => {
    const first = `# First\n\n${'x'.repeat(200 * 1024)}\n`;
    const later = `# Later\n\n${'y'.repeat(100 * 1024)}\n`;
    const laterNames = Array.from({ length: 150 }, (_, index) => `later-${index}`);
    const replaying = ledger({
      'first.md': first,
      ...Object.fromEntries(laterNames.map((name) => [`${name}.md`, later])),
    });

    const report = await buildExecReport(
      { ledger: replaying, advise: clean },
      {
        reads: ['first', ...laterNames].map((name) => ({
          path: `${name}.md`,
          documentPath: storedDocumentPath(`${name}.md`),
          version: VERSION,
        })),
        documents: [],
        committed: [],
        adviseReads: true,
        movedDocs: [],
        renamedFolders: [],
      },
    );

    expect(replaying.replayed).toHaveLength(50);
    expect(report.unvalidatedPaths).toEqual(laterNames.map((name) => `${name}.md`));
    expect(report.advisories).toEqual([{ path: 'first.md', warnings: [], brokenLinks: [] }]);
  });
});

describe('buildExecReport with what an exec runner read and checked after a move', () => {
  const note = '---\ntitle: Note\n---\nSee [gone](gone.md).\n';
  const found = {
    warnings: deferredWriteLinkAdvisory().warnings,
    brokenLinks: [{ href: 'gone.md', resolvedTo: 'gone', reason: 'no_such_document' as const }],
  };

  function counting(pages: Record<string, string>) {
    const replaying = ledger(pages);
    const linted: string[] = [];
    const searched: (readonly string[])[] = [];
    return {
      replaying,
      linted,
      searched,
      advise: (async (_documentPath, source) => {
        linted.push(source);
        return { warnings: [], brokenLinks: [] };
      }) satisfies AdviseDocument,
      mentions: (async (roots) => {
        searched.push(roots);
        return [];
      }) satisfies FindMentions,
    };
  }

  function readRequest(runnerVersion: string) {
    return {
      reads: [{ path: 'note.md', documentPath: storedDocumentPath('note.md'), version: VERSION }],
      documents: [],
      committed: [],
      adviseReads: true,
      movedDocs: [],
      renamedFolders: [],
      runner: {
        writes: [],
        reads: [
          {
            path: 'note.md',
            version: runnerVersion,
            identity: { title: 'Note', frontmatter: { title: 'Note' } },
            lint: { bytes: note.length, oversized: false, advisories: found },
          },
        ],
        linkTargetsKey: LINKED_AGAINST_FILES,
      },
    };
  }

  test('a page the runner read at the version main would replay is enriched and advised without a replay or lint on main', async () => {
    const main = counting({ 'note.md': note });

    const report = await buildExecReport(
      { ledger: main.replaying, advise: main.advise, linkTargets: FILES },
      readRequest('e.1'),
    );

    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'note.md', title: 'Note', frontmatter: { title: 'Note' } }),
    ]);
    expect(report.advisories).toEqual([{ path: 'note.md', ...found }]);
    expect(main.replaying.replayed).toEqual([]);
    expect(main.linted).toEqual([]);
  });

  test('a page the runner read at another version is replayed and linted on main', async () => {
    const main = counting({ 'note.md': note });

    const report = await buildExecReport(
      { ledger: main.replaying, advise: main.advise, linkTargets: FILES },
      readRequest('e:0'),
    );

    expect(main.replaying.replayed).toEqual(['note.md']);
    expect(main.linted).toEqual([note]);
    expect(report.advisories).toEqual([{ path: 'note.md', warnings: [], brokenLinks: [] }]);
  });

  const movedNote = {
    reads: [],
    documents: [],
    committed: [],
    adviseReads: true,
    renamedFolders: [],
    movedDocs: [{ from: storedDocumentPath('xa/note.md'), to: storedDocumentPath('xb/note.md') }],
    relinked: [storedDocumentPath('xa/other.md')],
    runner: { writes: [], reads: [], linkTargetsKey: LINKED_AGAINST_FILES },
  };

  test('the runner follow-up checks a move, and main neither replays, lints nor scans for referrers', async () => {
    const main = counting({ 'xb/note.md': '# Note\n' });
    const asked: unknown[] = [];
    const referrer = { path: 'xa/other.md', warnings: [], brokenLinks: found.brokenLinks };

    const report = await buildExecReport(
      {
        ledger: main.replaying,
        advise: main.advise,
        mentions: main.mentions,
        remoteMoves: async (input) => {
          asked.push(input);
          return {
            advisories: [referrer],
            unsearched: [],
            failedChecks: [],
            unvalidated: [],
            oversized: [],
            refused: [],
            budgetLeft: { documents: 49, bytes: 1000 },
          };
        },
      },
      movedNote,
    );

    expect(report.advisories).toEqual([referrer]);
    expect(asked).toEqual([
      {
        movedDocs: movedNote.movedDocs,
        renamedFolders: [],
        writtenPaths: [],
        relinked: ['xa/other.md'],
        budgetLeft: { documents: 50, bytes: 256 * 1024 },
      },
    ]);
    expect(main.replaying.replayed).toEqual([]);
    expect(main.linted).toEqual([]);
    expect(main.searched).toEqual([]);
  });

  test('a follow-up from a runner that spells its advisories the pre-upgrade way is reported in the published spelling', async () => {
    const main = counting({ 'xb/note.md': '# Note\n' });
    const onWire = {
      path: 'xa/other.md',
      warnings: [{ kind: 'link-check-deferred', message: 'Links were not checked.' }],
      brokenLinks: [{ href: 'note.md', resolvedTo: 'xa/note', reason: 'no-such-doc' }],
    };

    const report = await buildExecReport(
      {
        ledger: main.replaying,
        advise: main.advise,
        mentions: main.mentions,
        remoteMoves: async () =>
          ({
            advisories: [onWire],
            unsearched: [],
            failedChecks: [],
            unvalidated: [],
            oversized: [],
            refused: [],
            budgetLeft: { documents: 49, bytes: 1000 },
          }) as unknown as MovesReport,
      },
      movedNote,
    );

    expect(report.advisories).toEqual([
      {
        path: 'xa/other.md',
        warnings: [{ kind: 'link_check_deferred', message: 'Links were not checked.' }],
        brokenLinks: [{ href: 'note.md', resolvedTo: 'xa/note', reason: 'no_such_document' }],
      },
    ]);
  });

  test('a follow-up that fails leaves the move unsearched and its page unchecked, with no scan on main', async () => {
    const main = counting({ 'xb/note.md': '# Note\n' });

    const report = await buildExecReport(
      {
        ledger: main.replaying,
        advise: main.advise,
        mentions: main.mentions,
        remoteMoves: async () => {
          throw new Error('the runner did not answer');
        },
      },
      movedNote,
    );

    expect(report.unsearchedMoves).toEqual([
      { from: 'xa/note.md', root: 'xa/note', cause: 'search-unavailable' },
    ]);
    expect(report.failedMoveChecks).toEqual(['xb/note.md']);
    expect(main.replaying.replayed).toEqual([]);
    expect(main.searched).toEqual([]);
  });

  test('the budget the follow-up leaves bounds the reads main advises afterwards', async () => {
    const main = counting({ 'note.md': note });

    const report = await buildExecReport(
      {
        ledger: main.replaying,
        advise: main.advise,
        remoteMoves: async () => ({
          advisories: [],
          unsearched: [],
          failedChecks: [],
          unvalidated: [],
          oversized: [],
          refused: [],
          budgetLeft: { documents: 0, bytes: 0 },
        }),
      },
      { ...readRequest('e.1'), movedDocs: movedNote.movedDocs },
    );

    expect(report.unvalidatedPaths).toEqual(['note.md']);
    expect(report.advisories).toEqual([]);
  });
});

describe('buildExecReport reading a page it read from the stored markdown', () => {
  const page = '---\ntitle: Plan\n---\nSee [gone](gone.md).\n';
  const read = {
    path: 'plan.md',
    documentPath: storedDocumentPath('plan.md'),
    version: { epoch: 'e', seq: 3 },
  };
  const request = {
    reads: [read],
    documents: [],
    committed: [],
    adviseReads: true,
    movedDocs: [],
    renamedFolders: [],
  };

  test('takes the text from the stored markdown at the version read, without replaying it', async () => {
    const store = ledger({});
    const advised: string[] = [];

    const report = await buildExecReport(
      {
        ledger: store,
        corpus: {
          readMirroredHead: async () => ({ ok: true, content: page, version: read.version }),
        },
        advise: async (_documentPath, source) => {
          advised.push(source);
          return clean(storedDocumentPath('plan.md'), source);
        },
      },
      request,
    );

    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'plan.md', title: 'Plan' }),
    ]);
    expect(advised).toEqual([page]);
    expect(store.replayed).toEqual([]);
  });

  test.each([
    { epoch: 'e', seq: 2 },
    { epoch: 'earlier-lineage', seq: 3 },
  ])('replays the page when the stored markdown is at another version (%o)', async (version) => {
    const store = ledger({ 'plan.md': page });

    const report = await buildExecReport(
      {
        ledger: store,
        corpus: {
          readMirroredHead: async () => ({ ok: true, content: 'older text\n', version }),
        },
        advise: clean,
      },
      request,
    );

    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'plan.md', title: 'Plan' }),
    ]);
    expect(store.replayed).toEqual(['plan.md']);
  });

  test('replays the page when the stored markdown cannot be read, and still reports every page', async () => {
    const store = ledger({ 'plan.md': page });

    const report = await buildExecReport(
      {
        ledger: store,
        corpus: {
          readMirroredHead: async () => {
            throw new Error('stored markdown manifest is invalid');
          },
        },
        advise: clean,
      },
      request,
    );

    expect(report.failure).toBeUndefined();
    expect(report.enrichedPaths).toEqual([
      expect.objectContaining({ path: 'plan.md', title: 'Plan' }),
    ]);
    expect(store.replayed).toEqual(['plan.md']);
  });
});
