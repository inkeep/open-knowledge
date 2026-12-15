import type {
  BrainSearchIntent,
  BrainSearchRanking,
  SearchScope,
  SearchSuccess,
} from '@inkeep/openknowledge-core';

export interface SearchService {
  buildSearchResponse(params: {
    query: string;
    intent: BrainSearchIntent;
    ranking: BrainSearchRanking | undefined;
    scopes: SearchScope[] | undefined;
    limit: number | undefined;
    signal?: AbortSignal;
    remainingMs?: () => number | undefined;
    requestId?: string;
  }): Promise<SearchSuccess>;
  prewarm(): void;
}
