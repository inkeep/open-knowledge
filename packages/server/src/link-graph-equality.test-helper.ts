import { wikiLinkStem } from '@inkeep/openknowledge-core/constants/doc-extensions';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import { type CorpusMutation, expandMoves, type LinkCorpus } from './link-corpus.test-helper.ts';
import type { LinkGraphReads } from './link-graph-reads.ts';
import type { NamePage } from './link-list-keyset.ts';
import { ReferenceLinkStore } from './reference-link-store.test-helper.ts';

export interface LinkGraphEngine {
  readonly reads: LinkGraphReads;
  readonly apply: (mutations: readonly CorpusMutation[]) => void | Promise<void>;
}

export interface EqualityMismatch {
  readonly step: string;
  readonly method: string;
  readonly args: string;
  readonly expected: string;
  readonly actual: string;
}

export interface EqualityReport {
  readonly checkpoints: number;
  readonly checks: number;
  readonly mismatches: readonly EqualityMismatch[];
}

interface CorpusPage {
  readonly seq: number;
  readonly markdown: string;
}

interface CorpusState {
  readonly pages: Map<string, CorpusPage>;
  readonly files: Set<string>;
  nextSeq: number;
}

function applyToState(state: CorpusState, mutations: readonly CorpusMutation[]): void {
  for (const mutation of mutations.flatMap((m) =>
    expandMoves(m, state.pages.keys(), state.files),
  )) {
    switch (mutation.kind) {
      case 'write-page': {
        const seq = state.pages.get(mutation.name)?.seq ?? state.nextSeq++;
        state.pages.set(mutation.name, { seq, markdown: mutation.markdown });
        break;
      }
      case 'delete-page':
        state.pages.delete(mutation.name);
        break;
      case 'rename-page': {
        const page = state.pages.get(mutation.from);
        if (page === undefined) throw new Error(`no page ${mutation.from}`);
        state.pages.delete(mutation.from);
        state.pages.set(mutation.to, page);
        break;
      }
      case 'upload-file':
        state.files.add(mutation.path);
        break;
      case 'delete-file':
        state.files.delete(mutation.path);
        break;
    }
  }
}

interface ReadCall {
  readonly method: string;
  readonly args: string;
  readonly read: (reads: LinkGraphReads) => Promise<unknown>;
}

const WALK_LIMIT = 2;

async function everyPage<Item>(
  read: (page: NamePage) => Promise<{ readonly items: readonly Item[] }>,
  nameOf: (item: Item) => string,
): Promise<Item[]> {
  const walked: Item[] = [];
  let position: NamePage['position'];
  for (;;) {
    const { items } = await read({ position, limit: WALK_LIMIT });
    walked.push(...items.slice(0, WALK_LIMIT));
    const last = items[WALK_LIMIT - 1];
    if (items.length <= WALK_LIMIT || last === undefined) return walked;
    position = { after: nameOf(last) };
  }
}

function sortedLinks(links: readonly { from: string; to: string }[]) {
  return [...links].sort(
    (a, b) => compareSpellings(a.from, b.from) || compareSpellings(a.to, b.to),
  );
}

function readCalls(
  pages: readonly string[],
  deadTargets: readonly string[],
  tags: readonly string[],
): ReadCall[] {
  const probes = [...pages, ...deadTargets, 'Area-0/Page-0', 'area-0', 'nowhere'];
  const calls: ReadCall[] = [
    {
      method: 'backlinkCounts',
      args: `${probes.length} names`,
      read: (reads) => reads.backlinkCounts(probes),
    },
    {
      method: 'backlinkCounts',
      args: 'repeated and respelled names',
      read: (reads) =>
        reads.backlinkCounts([
          ...probes,
          ...probes,
          ...probes.map((name) => name.toUpperCase()),
          ...probes.map((name) =>
            wikiLinkStem(name) === name ? `${name}.md` : wikiLinkStem(name),
          ),
          'area-3/cafe\u0301.md',
          'area-3/caf\u00e9.md',
        ]),
    },
    { method: 'graph', args: '{}', read: (reads) => reads.graph({}).then(withSortedLinks) },
    { method: 'deadLinks', args: 'all', read: (reads) => reads.deadLinks(undefined) },
    {
      method: 'deadLinks',
      args: pages.slice(0, 5).join(','),
      read: (reads) => reads.deadLinks(pages.slice(0, 5)),
    },
    { method: 'hubs', args: '5', read: (reads) => reads.hubs(5) },
    { method: 'hubs', args: '50', read: (reads) => reads.hubs(50) },
    { method: 'tags', args: '', read: (reads) => reads.tags() },
    {
      method: 'tagsPages',
      args: '',
      read: (reads) =>
        everyPage(
          (page) => reads.tagsPage(page),
          (tag) => tag.name,
        ),
    },
  ];
  for (const mode of ['both', 'incoming', 'outgoing'] as const) {
    calls.push({ method: 'orphans', args: mode, read: (reads) => reads.orphans(mode) });
    calls.push({
      method: 'orphansPages',
      args: mode,
      read: (reads) =>
        everyPage(
          (page) => reads.orphansPage(mode, page),
          (row) => row.name,
        ),
    });
  }
  for (const name of probes) {
    calls.push({ method: 'backlinks', args: name, read: (reads) => reads.backlinks(name) });
    calls.push({
      method: 'backlinksPages',
      args: name,
      read: (reads) =>
        everyPage(
          (page) => reads.backlinksPage(name, page),
          (row) => row.name,
        ),
    });
    calls.push({
      method: 'forwardLinks',
      args: name,
      read: (reads) => reads.forwardLinks(name).then(({ items }) => ({ items })),
    });
  }
  for (const name of pages.filter((_, index) => index % 7 === 0))
    for (const degrees of [1, 2])
      calls.push({
        method: 'graph',
        args: `${name} degrees ${degrees}`,
        read: (reads) => reads.graph({ documentPath: name, degrees }).then(withSortedLinks),
      });
  for (const tag of tags)
    calls.push(
      {
        method: 'taggedDocuments',
        args: tag,
        read: (reads) => reads.taggedDocuments(tag),
      },
      {
        method: 'taggedDocumentsPages',
        args: tag,
        read: (reads) =>
          everyPage(
            (page) => reads.taggedDocumentsPage(tag, page),
            (row) => row.name,
          ),
      },
    );
  return calls;
}

function withSortedLinks<T extends { links: readonly { from: string; to: string }[] }>(
  graph: T,
): T {
  return { ...graph, links: sortedLinks(graph.links) };
}

const dropStoreAssignedId = (key: string, value: unknown) => (key === 'id' ? undefined : value);

function storeIdlessJson(answer: unknown): string {
  return JSON.stringify(answer, dropStoreAssignedId);
}

export function withoutStoreAssignedIds(answer: unknown): unknown {
  return JSON.parse(storeIdlessJson(answer));
}

export async function runLinkGraphEquality(options: {
  readonly corpus: LinkCorpus;
  readonly candidate: LinkGraphEngine;
  readonly methods?: ReadonlySet<string>;
}): Promise<EqualityReport> {
  const state: CorpusState = { pages: new Map(), files: new Set(), nextSeq: 0 };
  const reference = new ReferenceLinkStore();
  const oracle = reference.reads;
  const mismatches: EqualityMismatch[] = [];
  let checks = 0;
  let checkpoints = 0;
  const checkpoint = async (step: string) => {
    checkpoints++;
    const pages = [...state.pages.keys()].sort(compareSpellings);
    const deadTargets = (await oracle.deadLinks(undefined)).items.map((entry) => entry.target);
    const tags = (await oracle.tags()).items.map((tag) => tag.name);
    for (const call of readCalls(pages, deadTargets, tags)) {
      if (options.methods !== undefined && !options.methods.has(call.method)) continue;
      checks++;
      const expected = storeIdlessJson(await call.read(oracle));
      const actual = storeIdlessJson(await call.read(options.candidate.reads));
      if (expected !== actual)
        mismatches.push({ step, method: call.method, args: call.args, expected, actual });
    }
  };
  applyToState(state, options.corpus.seed);
  reference.apply(options.corpus.seed);
  await options.candidate.apply(options.corpus.seed);
  await checkpoint('seed');
  for (const step of options.corpus.steps) {
    applyToState(state, step.mutations);
    reference.apply(step.mutations);
    await options.candidate.apply(step.mutations);
    await checkpoint(step.label);
  }
  return { checkpoints, checks, mismatches };
}

export function describeMismatch(mismatch: EqualityMismatch): string {
  return `${mismatch.step}: ${mismatch.method}(${mismatch.args})`;
}
