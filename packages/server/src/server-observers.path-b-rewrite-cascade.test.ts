import {
  BridgeMergeContentLossError,
  MarkdownManager,
  mergeThreeWay,
  normalizeBridge,
  sharedExtensions,
} from '@inkeep/openknowledge-core';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { __resetBridgeWatchdogForTests } from './bridge-watchdog.ts';
import { FILE_WATCHER_ORIGIN } from './external-change.ts';
import { getMetrics, resetMetrics } from './metrics.ts';
import { setupServerObservers } from './server-observers.ts';

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const schema = getSchema(sharedExtensions);

const SEED = [
  '---',
  'title: All hands',
  '---',
  '',
  '# All hands',
  '',
  '- Alice: started',
  '- Bob: started',
  '- Carol: started',
  '',
  'Notes go here.',
  '',
].join('\n');

const LATER_BATCHES = [' the', ' release', ' notes', ' today'];

const ENV_KEYS = [
  'NODE_ENV',
  'OK_RETHROW_BRIDGE_LOSS',
  'OK_BRIDGE_THROW_ON_VIOLATION',
  'OK_TELEMETRY_VERBOSE',
] as const;
let savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>;
let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  process.env.NODE_ENV = 'production';
  delete process.env.OK_RETHROW_BRIDGE_LOSS;
  delete process.env.OK_BRIDGE_THROW_ON_VIOLATION;
  process.env.OK_TELEMETRY_VERBOSE = '1';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-10-05T16:32:00Z'));
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  __resetBridgeWatchdogForTests();
  resetMetrics();
});

afterEach(() => {
  warnSpy.mockRestore();
  vi.useRealTimers();
  for (const key of ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

type HistoryEntry =
  | { kind: 'ytext'; text: string }
  | { kind: 'merge'; base: string; user: string; rejected: boolean };

interface ConcurrentRewriteRun {
  serverText: string;
  serverFragment: string;
  aliceFragment: string;
  sourceText: string;
  history: HistoryEntry[];
  lossReports: string[];
  metrics: ReturnType<typeof getMetrics>;
}

type SourceRewrite = 'replace-word' | 'delete-word';

const connection = (who: string) => ({ source: 'connection' as const, context: { origin: who } });

function findTextNode(root: Y.XmlFragment | Y.XmlElement, needle: string): Y.XmlText | null {
  for (let i = 0; i < root.length; i++) {
    const child = root.get(i);
    if (child instanceof Y.XmlText && child.toString().includes(needle)) return child;
    if (child instanceof Y.XmlElement) {
      const found = findTextNode(child, needle);
      if (found) return found;
    }
  }
  return null;
}

function serializeFragment(fragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

function aliceLine(markdown: string): string {
  return markdown.split('\n').find((line) => line.startsWith('- Alice:')) ?? '';
}

function contentLossReports(): string[] {
  const lost: string[] = [];
  for (const call of warnSpy.mock.calls) {
    const [first] = call;
    if (typeof first !== 'string' || !first.includes('"bridge-merge-content-loss"')) continue;
    const payload = JSON.parse(first) as { lostSubstrings: unknown[] };
    for (const entry of payload.lostSubstrings) {
      if (typeof entry === 'string') lost.push(entry);
    }
  }
  return lost;
}

function runConcurrentRewrite(opts: {
  rewrite: SourceRewrite;
  aliceFirstEditAfterRewrite?: (aliceText: Y.XmlText) => void;
  laterBatches?: readonly string[];
  msBetweenLaterBatches?: number;
}): ConcurrentRewriteRun {
  const server = new Y.Doc();
  const serverFragment = server.getXmlFragment('default');
  const serverText = server.getText('source');
  server.transact(() => composeAndWriteRawBody(server, SEED, 'file-watcher'), FILE_WATCHER_ORIGIN);

  const history: HistoryEntry[] = [{ kind: 'ytext', text: serverText.toString() }];
  serverText.observe(() => history.push({ kind: 'ytext', text: serverText.toString() }));

  const cleanup = setupServerObservers({
    doc: server,
    xmlFragment: serverFragment,
    ytext: serverText,
    mdManager,
    schema,
    documentPath: 'all-hands/rewrite-cascade',
    mergeThreeWay: (base, user, agent) => {
      try {
        const merged = mergeThreeWay(base, user, agent);
        history.push({ kind: 'merge', base, user, rejected: false });
        return merged;
      } catch (err) {
        history.push({
          kind: 'merge',
          base,
          user,
          rejected: err instanceof BridgeMergeContentLossError,
        });
        throw err;
      }
    },
  });

  const clone = (): Y.Doc => {
    const peer = new Y.Doc();
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server));
    return peer;
  };
  const alice = clone();
  const source = clone();
  const sourceText = source.getText('source');
  const push = (peer: Y.Doc, who: string) =>
    Y.applyUpdate(
      server,
      Y.encodeStateAsUpdate(peer, Y.encodeStateVector(server)),
      connection(who),
    );
  const pull = (peer: Y.Doc) =>
    Y.applyUpdate(peer, Y.encodeStateAsUpdate(server, Y.encodeStateVector(peer)));
  const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const aliceTypes = (edit: (aliceText: Y.XmlText) => void) => {
    const node = findTextNode(alice.getXmlFragment('default'), 'Alice');
    if (!node) throw new Error('Alice list item is missing from the WYSIWYG fragment');
    alice.transact(() => edit(node));
    push(alice, 'wysiwyg-alice');
  };
  const append = (batch: string) => (node: Y.XmlText) => node.insert(node.length, batch);

  source.transact(() => {
    const carolEnd = sourceText.toString().indexOf('- Carol: started') + '- Carol: started'.length;
    sourceText.insert(carolEnd, ' (out)');
  });
  push(source, 'source-peer');

  advance(300);
  aliceTypes(append(' shipped'));

  advance(300);
  pull(source);
  source.transact(() => {
    const wordEnd =
      sourceText.toString().indexOf('- Alice: started shipped') + '- Alice: started shipped'.length;
    if (opts.rewrite === 'replace-word') {
      sourceText.delete(wordEnd - 'shipped'.length, 'shipped'.length);
      sourceText.insert(wordEnd - 'shipped'.length, 'is on call');
    } else {
      sourceText.delete(wordEnd - ' shipped'.length, ' shipped'.length);
    }
  });
  push(source, 'source-peer');

  if (opts.aliceFirstEditAfterRewrite) {
    advance(400);
    aliceTypes(opts.aliceFirstEditAfterRewrite);
  }
  for (const batch of opts.laterBatches ?? LATER_BATCHES) {
    advance(opts.msBetweenLaterBatches ?? 400);
    aliceTypes(append(batch));
  }

  for (let i = 0; i < 12; i++) {
    advance(250);
    server.transact(() => server.getMap('side-channel').set('tick', i), connection('other-peer'));
  }
  advance(3000);
  server.transact(
    () => server.getMap('side-channel').set('tick', 'idle'),
    connection('other-peer'),
  );
  pull(alice);
  pull(source);

  const run: ConcurrentRewriteRun = {
    serverText: serverText.toString(),
    serverFragment: serializeFragment(serverFragment),
    aliceFragment: serializeFragment(alice.getXmlFragment('default')),
    sourceText: sourceText.toString(),
    history,
    lossReports: contentLossReports(),
    metrics: getMetrics(),
  };
  cleanup();
  return run;
}

type MergeEntry = Extract<HistoryEntry, { kind: 'merge' }>;

function mergeBasesNeitherHeldNorAbsorbed(history: HistoryEntry[]): string[] {
  const reachable = new Set<string>();
  const offenders: string[] = [];
  for (const entry of history) {
    if (entry.kind === 'ytext') {
      reachable.add(normalizeBridge(entry.text));
      continue;
    }
    if (!reachable.has(normalizeBridge(entry.base))) offenders.push(aliceLine(entry.base));
    if (!entry.rejected) reachable.add(normalizeBridge(entry.user));
  }
  return offenders;
}

function rejectedMerges(history: HistoryEntry[]): MergeEntry[] {
  return history.filter((entry): entry is MergeEntry => entry.kind === 'merge' && entry.rejected);
}

function occurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

describe('Observer A: WYSIWYG typing while a source peer rewrites the same line', () => {
  test('every batch typed after the source peer rewrote the word before the caret lands once, after the rewrite, for every peer', () => {
    const run = runConcurrentRewrite({ rewrite: 'replace-word' });

    const expected = '- Alice: started is on call the release notes today';
    expect(aliceLine(run.serverText)).toBe(expected);
    expect(aliceLine(run.serverFragment)).toBe(expected);
    expect(aliceLine(run.aliceFragment)).toBe(expected);
    expect(aliceLine(run.sourceText)).toBe(expected);
    expect(run.serverText).toContain('- Carol: started (out)\n');
    expect(run.serverText).toContain('- Bob: started\n');
  });

  test('every merge base in that exchange is a state Y.Text held or absorbed through a merge that kept both sides', () => {
    const run = runConcurrentRewrite({ rewrite: 'replace-word' });

    expect(run.history.some((entry) => entry.kind === 'merge')).toBe(true);
    expect(mergeBasesNeitherHeldNorAbsorbed(run.history)).toEqual([]);
  });

  test('every keystroke typed one at a time after the source peer rewrote the word before the caret lands once, in order, for every peer', () => {
    const run = runConcurrentRewrite({
      rewrite: 'replace-word',
      laterBatches: [...' the release notes today'],
      msBetweenLaterBatches: 150,
    });

    const expected = '- Alice: started is on call the release notes today';
    expect(aliceLine(run.serverText)).toBe(expected);
    expect(aliceLine(run.serverFragment)).toBe(expected);
    expect(aliceLine(run.aliceFragment)).toBe(expected);
    expect(aliceLine(run.sourceText)).toBe(expected);
    expect(run.serverText).toContain('- Carol: started (out)\n');
    expect(run.serverText).toContain('- Bob: started\n');
  });

  test('control: when the source peer deletes the word before the caret, every later batch lands once for every peer', () => {
    const run = runConcurrentRewrite({ rewrite: 'delete-word' });

    const expected = '- Alice: started the release notes today';
    expect(aliceLine(run.serverText)).toBe(expected);
    expect(aliceLine(run.serverFragment)).toBe(expected);
    expect(aliceLine(run.aliceFragment)).toBe(expected);
    expect(aliceLine(run.sourceText)).toBe(expected);
  });
});

describe('Observer A: a same-word conflict between WYSIWYG and source peers', () => {
  const aliceCorrectsShippedToLanded = (node: Y.XmlText) => {
    node.delete(node.length - 'shipped'.length, 'shipped'.length);
    node.insert(node.length, 'landed');
  };

  const namesOnlyTheConflictingReplacement = (lost: string) => {
    const lostText = lost.trim();
    return (
      lostText.length > 0 &&
      ('landed'.includes(lostText) || lostText.includes('landed')) &&
      LATER_BATCHES.every((batch) => !lostText.includes(batch.trim()))
    );
  };

  test('the source rewrite and every batch typed after the conflicting edit each land once for every peer', () => {
    const run = runConcurrentRewrite({
      rewrite: 'replace-word',
      aliceFirstEditAfterRewrite: aliceCorrectsShippedToLanded,
    });

    for (const text of [run.serverText, run.serverFragment, run.aliceFragment, run.sourceText]) {
      const line = aliceLine(text);
      expect(occurrences(line, 'is on call')).toBe(1);
      for (const batch of LATER_BATCHES) expect(occurrences(line, batch)).toBe(1);
    }
  });

  test('only the conflicting edit is rejected and reported lost', () => {
    const run = runConcurrentRewrite({
      rewrite: 'replace-word',
      aliceFirstEditAfterRewrite: aliceCorrectsShippedToLanded,
    });

    expect(rejectedMerges(run.history).map((merge) => aliceLine(merge.user))).toHaveLength(1);
    expect(run.lossReports.length).toBeGreaterThan(0);
    expect(run.lossReports.filter((lost) => !namesOnlyTheConflictingReplacement(lost))).toEqual([]);
  });

  test('every residual merge while Observer B defers a re-derive skips the splice and reports derive-defer-pending', () => {
    const run = runConcurrentRewrite({
      rewrite: 'replace-word',
      aliceFirstEditAfterRewrite: aliceCorrectsShippedToLanded,
    });

    const residualMerges = run.metrics.observerAResidualMergeRuns;
    expect(residualMerges).toBeGreaterThan(0);
    expect(run.metrics.observerAResidualMergeSpliceUnavailable).toEqual({
      'derive-defer-pending': residualMerges,
    });
    expect(run.metrics.observerAResidualMergeSpliceLanded).toBe(0);
    expect(run.metrics.observerAResidualMergeSpliceBlockedLossy).toBe(0);
  });

  test('every word Alice typed is either still in Y.Text or named in a content-loss report', () => {
    const run = runConcurrentRewrite({
      rewrite: 'replace-word',
      aliceFirstEditAfterRewrite: aliceCorrectsShippedToLanded,
    });

    const finalLine = aliceLine(run.serverText);
    expect(finalLine.startsWith('- Alice: started')).toBe(true);
    for (const word of ['landed', 'the', 'release', 'notes', 'today']) {
      const kept = finalLine.split(' ').includes(word);
      const reported = run.lossReports.some((lost) => lost.includes(word) || word.includes(lost));
      expect({ word, keptOrReported: kept || reported }).toEqual({ word, keptOrReported: true });
    }
  });
});
