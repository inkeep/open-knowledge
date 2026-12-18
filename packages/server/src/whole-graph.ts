import { MANAGED_ARTIFACT_PREFIX_SKILL } from '@inkeep/openknowledge-core';
import { LINK_GRAPH_MAX_NODES } from '@inkeep/openknowledge-core/schemas/api';
import {
  externalNodeId,
  type GraphNode,
  parseSkillBundleDocAnyScope,
  skillBundleNeighbors,
} from './link-graph-index.ts';
import type { LinkGraph } from './link-graph-reads.ts';
import type {
  GraphChunk,
  GraphCursor,
  GraphExternal,
  PageFact,
  RequestScope,
  StoredLinkReads,
} from './stored-link-graph.ts';

export const GRAPH_BATCH_ROWS = 1024;
export const GRAPH_BATCH_BYTES = 1024 * 1024;
export const GRAPH_READS_PER_PAUSE = 8;

const SLICE_MS = 16;
const PAGE = 0;
const ENDPOINT = 1;
const URL_NODE = 2;
const collator = new Intl.Collator();
const NO_SKILL_REFS: ReadonlyMap<string, ReadonlySet<string>> = new Map();

interface Candidate {
  readonly id: string;
  phase: number;
  ordinal: number;
  position: number;
  page?: PageFact;
  folderTarget?: true;
  external?: GraphExternal;
}

class SourceWindow {
  private pages = new Map<number, PageFact>();

  enter(chunk: GraphChunk): void {
    if (chunk.pages.length > 0) this.pages = new Map(chunk.pages.map(({ id, fact }) => [id, fact]));
  }

  source(id: number): PageFact | undefined {
    return this.pages.get(id);
  }
}

function compareRank(id: string, phase: number, ordinal: number, other: Candidate): number {
  return collator.compare(id, other.id) || phase - other.phase || ordinal - other.ordinal;
}

function compare(a: Candidate, b: Candidate): number {
  return compareRank(a.id, a.phase, a.ordinal, b);
}

class GraphSelection {
  readonly byId = new Map<string, Candidate>();
  private readonly heap: Candidate[] = [];
  private ordinal = 0;
  truncated = false;

  private place(index: number, node: Candidate): void {
    node.position = index;
    this.heap[index] = node;
  }

  private sink(node: Candidate): void {
    let index = node.position;
    for (let child = index * 2 + 1; child < this.heap.length; child = index * 2 + 1) {
      if (child + 1 < this.heap.length && compare(this.heap[child], this.heap[child + 1]) < 0)
        child++;
      if (compare(node, this.heap[child]) >= 0) break;
      this.place(index, this.heap[child]);
      index = child;
    }
    this.place(index, node);
  }

  private offer(id: string, phase: number): Candidate | undefined {
    const ordinal = this.ordinal++;
    const known = this.byId.get(id);
    if (known !== undefined) {
      if (phase < known.phase) {
        known.phase = phase;
        known.ordinal = ordinal;
        this.sink(known);
      }
      return known;
    }
    if (this.heap.length === LINK_GRAPH_MAX_NODES) {
      this.truncated = true;
      const worst = this.heap[0];
      if (compareRank(id, phase, ordinal, worst) >= 0) return undefined;
      this.byId.delete(worst.id);
      const node: Candidate = { id, phase, ordinal, position: 0 };
      this.sink(node);
      this.byId.set(id, node);
      return node;
    }
    const node: Candidate = { id, phase, ordinal, position: 0 };
    let index = this.heap.length;
    while (index > 0) {
      const parent = (index - 1) >> 1;
      if (compare(this.heap[parent], node) >= 0) break;
      this.place(index, this.heap[parent]);
      index = parent;
    }
    this.place(index, node);
    this.byId.set(id, node);
    return node;
  }

  consider(chunk: GraphChunk, window: SourceWindow): void {
    for (const { fact } of chunk.pages) {
      const node = this.offer(fact.name, PAGE);
      if (node) node.page ??= fact;
    }
    for (const edge of chunk.edges) {
      const source = window.source(edge.sourceId);
      if (!source) continue;
      this.offer(source.name, ENDPOINT);
      this.offer(edge.target, ENDPOINT);
    }
    for (const page of chunk.targetPages) {
      const node = this.byId.get(page.name);
      if (node) node.page ??= page;
    }
    for (const target of chunk.folderTargets) {
      const node = this.byId.get(target);
      if (node) node.folderTarget = true;
    }
    for (const external of chunk.externals) {
      if (!window.source(external.sourceId)) continue;
      const node = this.offer(externalNodeId(external.url), URL_NODE);
      if (node) node.external = external;
    }
  }
}

type Pace = (windowEnded: boolean) => Promise<void>;

function pacer(source: StoredLinkReads): Pace {
  let started = performance.now();
  let reads = 0;
  return async (windowEnded) => {
    reads++;
    if (windowEnded || reads >= GRAPH_READS_PER_PAUSE || performance.now() - started >= SLICE_MS) {
      await source.pause();
      started = performance.now();
      reads = 0;
    }
  };
}

async function scan(
  source: StoredLinkReads,
  pace: Pace,
  consume: (chunk: GraphChunk, window: SourceWindow) => void,
): Promise<void> {
  const window = new SourceWindow();
  for (let cursor: GraphCursor = 0; ; ) {
    const after = cursor;
    const chunk: GraphChunk = await source.read((reader) => reader.graphChunk(after));
    window.enter(chunk);
    consume(chunk, window);
    if (chunk.done) return;
    cursor = chunk.cursor;
    await pace(typeof cursor === 'number');
  }
}

const encoder = new TextEncoder();

function segmentCount(target: string, limit: number): number {
  let end = target.length;
  while (end > 0 && target[end - 1] === '/') end--;
  let count = 1;
  for (let at = target.indexOf('/'); at !== -1 && at < end && count <= limit; ) {
    count++;
    at = target.indexOf('/', at + 1);
  }
  return count;
}

async function resolveFolders(
  source: StoredLinkReads,
  pace: Pace,
  targets: readonly string[],
  scope: RequestScope,
): Promise<void> {
  for (let start = 0; start < targets.length; ) {
    let end = start;
    let segments = 0;
    let bytes = 0;
    while (end < targets.length) {
      const target = targets[end];
      segments += segmentCount(target, GRAPH_BATCH_ROWS);
      bytes += encoder.encode(target).byteLength;
      if (end > start && (segments > GRAPH_BATCH_ROWS || bytes > GRAPH_BATCH_BYTES / 2)) break;
      end++;
    }
    const batch = targets.slice(start, end);
    await pace(true);
    const folders = await source.read((reader) => reader.graphFolders(batch));
    for (const { target, path } of folders) scope.folders.set(target, path);
    start = end;
  }
}

export async function wholeGraph(source: StoredLinkReads, scope: RequestScope): Promise<LinkGraph> {
  const selection = new GraphSelection();
  const kept = selection.byId;
  let forward = new Map<string, Set<string>>();
  let urls = new Map<string, Set<string>>();
  let anchors = new Map<string, { source: string; anchor: string }>();
  let skillPages: string[] = [];
  const keptSource = (page: PageFact) => {
    const node = kept.get(page.name);
    return node?.page?.docId === page.docId ? node : undefined;
  };
  const assemble = (chunk: GraphChunk, window: SourceWindow) => {
    for (const { fact } of chunk.pages)
      if (
        (fact.name[0] === '.' || fact.name.startsWith(MANAGED_ARTIFACT_PREFIX_SKILL)) &&
        kept.has(fact.name)
      )
        skillPages.push(fact.name);
    for (const edge of chunk.edges) {
      const source = window.source(edge.sourceId);
      const to = kept.get(edge.target);
      if (!source || !to) continue;
      if (edge.anchor) {
        const prior = anchors.get(to.id);
        if (!prior || collator.compare(source.name, prior.source) < 0)
          anchors.set(to.id, { source: source.name, anchor: edge.anchor });
      }
      const from = keptSource(source);
      if (!from) continue;
      const targets = forward.get(from.id) ?? new Set<string>();
      targets.add(to.id);
      forward.set(from.id, targets);
    }
    for (const external of chunk.externals) {
      const source = window.source(external.sourceId);
      const to = kept.get(externalNodeId(external.url));
      if (!source || !to) continue;
      to.external = external;
      const sources = urls.get(to.id) ?? new Set<string>();
      const from = keptSource(source);
      if (from) sources.add(from.id);
      urls.set(to.id, sources);
    }
  };
  const pace = pacer(source);
  let assembling = true;
  await scan(source, pace, (chunk, window) => {
    selection.consider(chunk, window);
    if (!assembling) return;
    if (!selection.truncated) {
      assemble(chunk, window);
      return;
    }
    assembling = false;
    forward = new Map();
    urls = new Map();
    anchors = new Map();
    skillPages = [];
  });

  const ranked = [...kept.values()].sort(compare);
  if (selection.truncated && ranked.some((node) => node.phase !== URL_NODE)) {
    await pace(true);
    await scan(source, pace, assemble);
  }

  const bundles = new Map<string, Map<string, true>>();
  for (const name of skillPages) {
    const skill = parseSkillBundleDocAnyScope(name);
    if (!skill || !kept.has(skill.skillPath)) continue;
    const bundle = bundles.get(skill.skillPath) ?? new Map<string, true>();
    if (kept.has(name)) bundle.set(name, true);
    bundles.set(skill.skillPath, bundle);
  }

  const links: LinkGraph['links'] = [];
  for (const [source, targets] of forward)
    for (const target of targets) links.push({ source, target });
  for (const [target, sources] of urls)
    for (const source of sources) links.push({ source, target });
  for (const [source, bundle] of bundles) {
    for (const target of skillBundleNeighbors(source, bundle, NO_SKILL_REFS)) {
      if (forward.get(source)?.has(target) || forward.get(target)?.has(source)) continue;
      links.push({ source, target });
    }
  }
  await resolveFolders(
    source,
    pace,
    ranked.flatMap(({ id, folderTarget }) => (folderTarget ? [id] : [])),
    scope,
  );
  const nodes = ranked.map(({ id, external, page }): GraphNode => {
    if (external) return { kind: 'external', id, url: external.url, label: external.label };
    if (page) scope.facts.set(id, page);
    return { kind: 'doc', id, documentPath: id, anchor: anchors.get(id)?.anchor ?? null };
  });
  return { nodes, links, truncated: selection.truncated };
}
