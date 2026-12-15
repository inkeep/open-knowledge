import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type CappedStoredHeads,
  type CollaborationPersistence,
  type MirroredHeadResult,
  mentionMatcher,
  RENAME_CANDIDATE_BYTE_BUDGET,
  type StoredHeadEntry,
  type StoredHeadStat,
  type StoredHeadsCap,
  type StoredHeadsMentionOptions,
} from './providers.ts';

export interface DocumentCorpusReadService {
  readStoredHeads(): Promise<readonly StoredHeadEntry[]>;
  readStoredHeadsMentioning(
    needles: readonly string[],
    options: StoredHeadsMentionOptions,
  ): Promise<CappedStoredHeads>;
  readStoredHeadsCapped(cap: StoredHeadsCap): Promise<CappedStoredHeads>;
  readMirroredHead(name: DocumentPath): Promise<MirroredHeadResult>;
  mirroredHeadsMentioning(
    needles: readonly string[],
  ): Promise<ReadonlyMap<DocumentPath, boolean> | undefined>;
  statStoredHeads(
    names: readonly DocumentPath[],
  ): Promise<ReadonlyMap<DocumentPath, StoredHeadStat>>;
}

export interface DocumentCorpusReadServiceDeps {
  readonly collaborationPersistence: Pick<
    CollaborationPersistence,
    | 'readStoredHeads'
    | 'readStoredHeadsMentioning'
    | 'readStoredHeadsCapped'
    | 'readMirroredHead'
    | 'mirroredHeadsMentioning'
    | 'statStoredHeads'
  >;
}

const TEXT_BUDGET = `${RENAME_CANDIDATE_BYTE_BUDGET / (1024 * 1024)} MiB`;

const STILL_INDEXING =
  'recently changed or imported documents are still being indexed, so not every document that may link to them can be checked yet. Try again once indexing finishes, which takes longer the larger the brain or import';

const LINK_CANDIDATE_REFUSALS = {
  'mentioning-moved-files': {
    retryable: false,
    reason: (limit: string) =>
      `more than ${limit} documents, or documents holding more than ${TEXT_BUDGET} of text, mention the moved files`,
  },
  'mentioning-unindexed-pages': { retryable: true, reason: () => STILL_INDEXING },
  'whole-project': {
    retryable: false,
    reason: (limit: string) =>
      `this brain has more. Document and folder renames work again once the brain has ${limit} documents or fewer`,
  },
  'linking-pages': {
    retryable: false,
    reason: (limit: string) => `more than ${limit} documents may link to the renamed documents`,
  },
  'linking-bytes': {
    retryable: false,
    reason: () =>
      `the documents that may link to the renamed documents hold more than ${TEXT_BUDGET} of text`,
  },
  'unindexed-pages': { retryable: true, reason: () => STILL_INDEXING },
  'link-index-incomplete': {
    retryable: true,
    reason: () =>
      'the brain is still indexing its links, so the documents that link to them cannot be found yet. Try again once indexing finishes, which takes longer the larger the brain or import',
  },
} as const satisfies Record<
  string,
  { readonly retryable: boolean; readonly reason: (limit: string) => string }
>;

type LinkCandidatePages = keyof typeof LINK_CANDIDATE_REFUSALS;

export class LinkCandidatesOverCapError extends Error {
  readonly counted: LinkCandidatePages;
  readonly cap: number;
  readonly retryable: boolean;
  readonly reason: string;
  constructor(counted: LinkCandidatePages, cap: number) {
    const limit = cap.toLocaleString('en-US');
    const refusal = LINK_CANDIDATE_REFUSALS[counted];
    const reason = refusal.reason(limit);
    super(
      refusal.retryable
        ? `Nothing was renamed: ${reason}.`
        : `Nothing was renamed: a rename checks at most ${limit} documents for links to update, and ${reason}.`,
    );
    this.name = 'LinkCandidatesOverCapError';
    this.counted = counted;
    this.cap = cap;
    this.retryable = refusal.retryable;
    this.reason = reason;
  }
}

const NOT_MIRRORED: MirroredHeadResult = { ok: false, reason: 'not-mirrored' };

function capStoredHeads(heads: readonly StoredHeadEntry[], limit: number): CappedStoredHeads {
  return heads.length > limit ? { truncated: true } : { truncated: false, heads };
}

async function filterStoredHeads(
  persistence: Pick<CollaborationPersistence, 'readStoredHeads'>,
  needles: readonly string[],
  { limit, signal }: StoredHeadsMentionOptions,
): Promise<CappedStoredHeads> {
  const mentions = mentionMatcher(needles);
  const stored = await persistence.readStoredHeads();
  signal?.throwIfAborted();
  return capStoredHeads(
    stored.filter((head) => mentions(head.content)),
    limit,
  );
}

export function createDocumentCorpusReadService(
  deps: DocumentCorpusReadServiceDeps,
): DocumentCorpusReadService {
  const { collaborationPersistence } = deps;
  return {
    readStoredHeads: () => collaborationPersistence.readStoredHeads(),
    readStoredHeadsMentioning: (needles, options) =>
      collaborationPersistence.readStoredHeadsMentioning?.(needles, options) ??
      filterStoredHeads(collaborationPersistence, needles, options),
    readStoredHeadsCapped: (cap) =>
      collaborationPersistence.readStoredHeadsCapped?.(cap) ??
      collaborationPersistence.readStoredHeads().then((heads) => capStoredHeads(heads, cap.limit)),
    readMirroredHead: async (name) =>
      (await collaborationPersistence.readMirroredHead?.(name)) ?? NOT_MIRRORED,
    mirroredHeadsMentioning: async (needles) =>
      collaborationPersistence.mirroredHeadsMentioning?.(needles),
    statStoredHeads: async (names) =>
      (await collaborationPersistence.statStoredHeads?.(names)) ?? new Map(),
  };
}
