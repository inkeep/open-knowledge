import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { RUNNER_REPORT_ADVISORIES, withAdvisorySpelling } from '../../advisory-spelling.ts';
import { brainDocumentAdvisor } from '../../mcp/brain/shared/advise.ts';
import { registryWriteAdvisoryTargets } from '../../write-advisory-links.ts';
import { memoryStore } from '../crdt-fs.test-helper.ts';
import { textDigest } from '../crdt-fs.ts';
import { corpusMentions } from '../exec-backlinks.ts';
import {
  type AdviseDocument,
  buildExecReport,
  linkTargetsKey,
  type MovesReport,
  type RunnerReport,
} from '../exec-report.ts';
import {
  createRemoteShell,
  REMOTE_SHELL_PROTOCOL,
  type RemoteShellMain,
  runRemoteMovesRequest,
  runRemoteShellRequest,
} from './index.ts';
import { readsOver } from './reads-over.test-helper.ts';

const logo = { 'img/logo.png': { byteLength: 4, contentType: 'image/png' } };

const asMainReceives = (report: RunnerReport) =>
  withAdvisorySpelling(report, RUNNER_REPORT_ADVISORIES, 'published');

const written = [
  '# New',
  '',
  'See [kept](kept.md), [peer](peer.md), [old](old.md), [moved](guide/a.md) and [stale](docs/a.md).',
  'The [logo](img/logo.png) and the [missing](img/missing.png) image, the [guide](guide/) and the [docs](docs/) folders.',
  '',
].join('\n');

async function onRunner(command: string, adviseWrites: boolean) {
  const store = memoryStore(
    { 'kept.md': '# Kept\n', 'old.md': '# Old\n', 'docs/a.md': '# A\n' },
    ['', 'docs', 'img'],
    { assets: logo },
  );
  const shell = createRemoteShell({
    send: async (request, main) =>
      structuredClone(
        await runRemoteShellRequest(structuredClone(request), { main, reads: readsOver(store) }),
      ),
  });
  return shell(
    { store, command },
    { agent: 'agent-a', ...(adviseWrites ? { report: { adviseReads: false } } : {}) },
  );
}

function trackDeadlineTimers() {
  vi.useFakeTimers();
  const timeouts = vi.spyOn(AbortSignal, 'timeout').mockImplementation((delay) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), delay);
    return controller.signal;
  });
  onTestFinished(() => {
    timeouts.mockRestore();
    vi.useRealTimers();
  });
}

describe('an exec runner asked to advise the pages it wrote', () => {
  test('a finished command report leaves no deadline timer', async () => {
    trackDeadlineTimers();
    const store = memoryStore({});
    const shell = createRemoteShell(
      {
        send: (request, main) => runRemoteShellRequest(request, { main, reads: readsOver(store) }),
      },
      { deadlineMs: 60_000 },
    );
    const run = await shell(
      { store, command: 'printf done' },
      { agent: 'agent-a', report: { adviseReads: true } },
    );
    expect(run.runnerReport).toBeDefined();
    expect(vi.getTimerCount()).toBe(0);
  });

  test('returns, for each page, what main would advise for the same text after the commit', async () => {
    const command = `mv docs guide && rm old.md && printf '# Peer\\n' > peer.md && cat > new.md <<'EOF'\n${written}EOF`;

    const run = await onRunner(command, true);

    const committed = memoryStore(
      { 'kept.md': '# Kept\n', 'guide/a.md': '# A\n', 'peer.md': '# Peer\n', 'new.md': written },
      ['', 'guide', 'img'],
      { assets: logo },
    );
    const main = mainAdvisorOf(committed);
    expect(run.refusal).toBeUndefined();
    expect(run.runnerReport?.linkTargetsKey).toBe(linkTargetsKey(committed.registry));
    expect(run.runnerReport && asMainReceives(run.runnerReport).writes).toEqual([
      {
        path: 'new.md',
        digest: textDigest(written),
        advisories: await main(storedDocumentPath('new.md'), written),
      },
      {
        path: 'peer.md',
        digest: textDigest('# Peer\n'),
        advisories: await main(storedDocumentPath('peer.md'), '# Peer\n'),
      },
    ]);
    const newPage = run.runnerReport?.writes[0]?.advisories;
    expect(newPage?.brokenLinks.map((link) => link.href).sort()).toEqual([
      'docs/',
      'docs/a.md',
      'img/missing.png',
      'old.md',
    ]);
  });

  test('judges a page written over a former text document by what it is after the command', async () => {
    const page = '# Readme\n\nSee [missing](missing.md).\n';
    const store = memoryStore({ README: 'plain text\n', 'kept.md': '# Kept\n' });
    const shell = createRemoteShell({
      send: async (request, main) =>
        structuredClone(
          await runRemoteShellRequest(structuredClone(request), { main, reads: readsOver(store) }),
        ),
    });
    const run = await shell(
      { store, command: `rm README && cat > README.md <<'EOF'\n${page}EOF` },
      { agent: 'agent-a', report: { adviseReads: false } },
    );

    const committed = memoryStore({ 'README.md': page, 'kept.md': '# Kept\n' });
    const main = mainAdvisorOf(committed);
    expect(run.refusal).toBeUndefined();
    expect(run.runnerReport && asMainReceives(run.runnerReport).writes).toEqual([
      {
        path: 'README.md',
        digest: textDigest(page),
        advisories: await main(storedDocumentPath('README.md'), page),
      },
    ]);
    expect(run.runnerReport?.writes[0]?.advisories.brokenLinks.map((link) => link.href)).toEqual([
      'missing.md',
    ]);
  });

  test('names a wiki embed of an asset the store does not hold as a missing file', async () => {
    const page = '# Embeds\n\n![[logo.png]] and ![[missing.png]]\n';

    const run = await onRunner(`cat > embeds.md <<'EOF'\n${page}EOF`, true);

    expect(run.refusal).toBeUndefined();
    expect(
      run.runnerReport?.writes[0]?.advisories.brokenLinks.map(({ href, reason }) => [href, reason]),
    ).toEqual([['missing.png', 'no-such-file']]);
  });

  test('spells the advisories it puts on the wire the way an older main reads them', async () => {
    const page = '# Diagram\n\n```mermaid\nflowchat LR\n  A-->B\n```\n\nSee [gone](gone.md).\n';

    const run = await onRunner(`cat > diagram.md <<'EOF'\n${page}EOF`, true);

    const advisories = run.runnerReport?.writes[0]?.advisories;
    expect(advisories?.warnings.map((warning) => warning.kind)).toEqual(['mermaid-parse-error']);
    expect(advisories?.brokenLinks.map(({ href, reason }) => [href, reason])).toEqual([
      ['gone.md', 'no-such-doc'],
    ]);
  });

  test('advises nothing unless main asks', async () => {
    const run = await onRunner("printf '# Peer\\n' > peer.md", false);

    expect(run.refusal).toBeUndefined();
    expect(run.runnerReport).toBeUndefined();
  });
});

function onMainOnly(): never {
  throw new Error('main replayed, linted or scanned a page the runner reported');
}

function mainAdvisorOf(store: ReturnType<typeof memoryStore>): AdviseDocument {
  return brainDocumentAdvisor(
    { admittedNames: async () => store.registry.catalogSnapshot().map((entry) => entry.path) },
    () => registryWriteAdvisoryTargets(store.registry),
  );
}

function mainOf(store: ReturnType<typeof memoryStore>): RemoteShellMain {
  return {
    tree: async () => ({
      catalog: store.registry.catalogSnapshot(),
      folders: store.registry.folderGraph(),
    }),
    stats: onMainOnly,
    mentions: (texts, limit) => store.corpus.readStoredHeadsMentioning(texts, { limit }),
    asset: onMainOnly,
    assetHead: onMainOnly,
    settledHead: onMainOnly,
  };
}

const untouched = { readStoredTextAt: onMainOnly };

describe('main reusing what a runner linted, only for the files the runner linted against', () => {
  const page = 'See [peer](peer.md) and [kept](kept.md).\n';
  const notes = 'Back to [kept](kept.md) and [peer](peer.md).\n';
  const before = { 'kept.md': '# Kept\n', 'notes.md': notes };
  const afterAnotherWriter = { 'notes.md': notes, 'peer.md': '# Peer\n' };

  async function ranOnRunner(command: string, adviseReads: boolean) {
    const store = memoryStore(before, ['']);
    const shell = createRemoteShell({
      send: async (request, main) =>
        structuredClone(
          await runRemoteShellRequest(structuredClone(request), { main, reads: readsOver(store) }),
        ),
    });
    const run = await shell({ store, command }, { agent: 'agent-a', report: { adviseReads } });
    if (run.changes === undefined || run.runnerReport === undefined)
      throw new Error('expected the runner to stage changes and report on them');
    return { store, run, changes: run.changes, report: run.runnerReport };
  }

  function lintingOn(store: ReturnType<typeof memoryStore>) {
    const linted: string[] = [];
    const advise = mainAdvisorOf(store);
    return {
      linted,
      advise: (async (documentPath, source) => {
        linted.push(documentPath);
        return advise(documentPath, source);
      }) satisfies AdviseDocument,
    };
  }

  function brokenHrefs(report: Awaited<ReturnType<typeof buildExecReport>>) {
    return report.advisories.flatMap((entry) => entry.brokenLinks.map((link) => link.href));
  }

  const writeNew = `cat > new.md <<'EOF'\n${page}EOF`;
  const committedNew = [
    { documentName: storedDocumentPath('new.md'), version: { epoch: 'e', seq: 1 } },
  ];

  test('a written page committed into the files the runner linted against keeps the runner advisories', async () => {
    const ran = await ranOnRunner(writeNew, false);
    const committed = memoryStore({ ...before, 'new.md': page }, ['']);
    const main = lintingOn(committed);

    const report = await buildExecReport(
      { ledger: untouched, advise: main.advise, linkTargets: committed.registry },
      {
        reads: [],
        documents: ran.changes.documents,
        committed: committedNew,
        movedDocs: [],
        renamedFolders: [],
        adviseReads: false,
        runner: ran.report,
      },
    );

    expect(main.linted).toEqual([]);
    expect(brokenHrefs(report)).toEqual(['peer.md']);
  });

  test('a written page committed after another writer changed the files is linted on main against them', async () => {
    const ran = await ranOnRunner(writeNew, false);
    const committed = memoryStore({ ...afterAnotherWriter, 'new.md': page }, ['']);
    const main = lintingOn(committed);

    const report = await buildExecReport(
      { ledger: untouched, advise: main.advise, linkTargets: committed.registry },
      {
        reads: [],
        documents: ran.changes.documents,
        committed: committedNew,
        movedDocs: [],
        renamedFolders: [],
        adviseReads: false,
        runner: ran.report,
      },
    );

    expect(ran.report.writes.flatMap((write) => write.advisories.brokenLinks)).toEqual([
      expect.objectContaining({ href: 'peer.md' }),
    ]);
    expect(main.linted).toEqual(['new.md']);
    expect(brokenHrefs(report)).toEqual(['kept.md']);
  });

  test('a page the runner read is linted on main when another writer changed the files since', async () => {
    const ran = await ranOnRunner('cat notes.md', true);
    const changed = memoryStore(afterAnotherWriter, ['']);
    const main = lintingOn(changed);

    const report = await buildExecReport(
      { ledger: ran.store.ledger, advise: main.advise, linkTargets: changed.registry },
      {
        reads: ran.run.reads,
        documents: [],
        committed: [],
        movedDocs: [],
        renamedFolders: [],
        adviseReads: true,
        runner: ran.report,
      },
    );

    expect(ran.report.reads).toEqual([
      expect.objectContaining({ path: 'notes.md', lint: expect.anything() }),
    ]);
    expect(main.linted).toEqual(['notes.md']);
    expect(brokenHrefs(report)).toEqual(['kept.md']);
  });
});

describe('what an exec runner reports about the pages it read', () => {
  test('gives main the same enrichment and advisories main would replay and lint for itself', async () => {
    const store = memoryStore(
      {
        'notes/a.md': '---\ntitle: Alpha\n---\n#Cramped\n\nSee [b](b.md) and [gone](gone.md).\n',
        'notes/b.md': '# Beta\n\nPlain.\n',
        'notes/c.txt.md': 'x\n',
      },
      ['', 'notes'],
    );
    const shell = createRemoteShell({
      send: async (request, main) =>
        structuredClone(
          await runRemoteShellRequest(structuredClone(request), {
            main,
            reads: readsOver(store),
          }),
        ),
    });
    const run = await shell(
      { store, command: 'cat notes/a.md notes/b.md' },
      { agent: 'agent-a', report: { adviseReads: true } },
    );
    const request = {
      reads: run.reads,
      documents: [],
      committed: [],
      adviseReads: true,
      movedDocs: [],
      renamedFolders: [],
    };

    const onMain = await buildExecReport(
      { ledger: store.ledger, advise: mainAdvisorOf(store) },
      request,
    );
    if (run.runnerReport === undefined) throw new Error('expected the runner to report');
    const fromRunner = await buildExecReport(
      { ledger: untouched, advise: onMainOnly, linkTargets: store.registry },
      { ...request, runner: run.runnerReport },
    );

    expect(run.runnerReport?.reads.map((read) => read.path)).toEqual(['notes/a.md', 'notes/b.md']);
    expect(fromRunner).toEqual(onMain);
    expect(onMain.enrichedPaths[0]).toMatchObject({ title: 'Alpha' });
    expect(
      onMain.advisories.flatMap((entry) => entry.brokenLinks.map((link) => link.href)),
    ).toEqual(['gone.md']);
  });
});

describe('the follow-up an exec runner runs after main commits a move', () => {
  const committed = () =>
    memoryStore(
      {
        'xb/note.md': '# Note\n\nSee [gone](gone.md).\n',
        'stale.md': 'Old link to [note](xa/note.md).\n',
        'fixed.md': 'Rewritten link to [note](xb/note.md), once [xa/note](xa/note.md).\n',
        'prose.md': 'We used to keep xa/note here.\n',
      },
      ['', 'xb'],
    );
  const movesRequest = {
    reads: [],
    documents: [],
    committed: [],
    adviseReads: false,
    renamedFolders: [],
    movedDocs: [{ from: storedDocumentPath('xa/note.md'), to: storedDocumentPath('xb/note.md') }],
    relinked: [storedDocumentPath('fixed.md')],
  };

  function checkMovesWithDeadline(
    store: ReturnType<typeof committed>,
    tree: RemoteShellMain['tree'],
  ) {
    return runRemoteMovesRequest(
      {
        protocol: REMOTE_SHELL_PROTOCOL,
        invocationId: 'move',
        tree: null,
        deadlineAt: Date.now() + 1_000,
        maxDocBytes: store.maxDocBytes,
        moves: { ...movesRequest, writtenPaths: [], budgetLeft: { documents: 10, bytes: 10_000 } },
      },
      { main: { ...mainOf(store), tree }, reads: readsOver(store) },
    );
  }

  test('a failed move check leaves no deadline timer', async () => {
    trackDeadlineTimers();
    const failure = new Error('tree unavailable');
    await expect(checkMovesWithDeadline(committed(), () => Promise.reject(failure))).rejects.toBe(
      failure,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  test('time spent getting the tree counts against the move check deadline', async () => {
    trackDeadlineTimers();
    const store = committed();
    const reply = await checkMovesWithDeadline(store, async () => {
      await vi.advanceTimersByTimeAsync(1_000);
      return mainOf(store).tree();
    });
    expect(reply).toMatchObject({ outcome: 'ran', moves: { failedChecks: ['xb/note.md'] } });
  });

  test('reports the moved page and its referrers as main would, while main neither replays, lints nor scans', async () => {
    const store = committed();
    store.editAfterMirror('fixed.md', (text) => {
      text.delete(0, text.length);
      text.insert(0, 'Rewritten link to [note](xb/note.md).\n');
    });

    const onMain = await buildExecReport(
      {
        ledger: store.ledger,
        advise: mainAdvisorOf(store),
        mentions: corpusMentions(store.corpus, () => store.registry.catalogSnapshot()),
      },
      movesRequest,
    );
    const onWire: MovesReport[] = [];
    const fromRunner = await buildExecReport(
      {
        ledger: untouched,
        advise: onMainOnly,
        mentions: onMainOnly,
        remoteMoves: async (moves) => {
          const reply = await runRemoteMovesRequest(
            structuredClone({
              protocol: REMOTE_SHELL_PROTOCOL,
              invocationId: 'follow-up',
              tree: null,
              maxDocBytes: store.maxDocBytes,
              moves,
            }),
            { main: mainOf(store), reads: readsOver(store) },
          );
          if (reply.outcome !== 'ran') throw new Error('the runner was busy');
          onWire.push(structuredClone(reply.moves));
          return structuredClone(reply.moves);
        },
      },
      movesRequest,
    );

    expect(
      onWire.flatMap((moves) =>
        moves.advisories.flatMap((entry) => entry.brokenLinks.map((link) => link.reason)),
      ),
    ).toEqual(['no-such-doc', 'no-such-doc']);
    expect(fromRunner).toEqual(onMain);
    expect(
      onMain.advisories.map((entry) => [entry.path, entry.brokenLinks.map((link) => link.href)]),
    ).toEqual([
      ['xb/note.md', ['gone.md']],
      ['stale.md', ['xa/note.md']],
    ]);
  });
});
