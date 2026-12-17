import { stripFrontmatter } from '@inkeep/openknowledge-core/extensions/frontmatter';
import {
  diffFrontmatter,
  type FrontmatterDelta,
} from '@inkeep/openknowledge-core/frontmatter-diff';
import { useEffect, useRef, useState } from 'react';
import { useDocumentContext } from '@/editor/DocumentContext';
import { syncPromise } from '@/editor/sync-promise';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { cloudUnavailableOfflineCopy, isCloudBrain } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { openDocumentVersionReader } from '@/lib/document-versions-client';
import { type HistoryRefusal, historyRefusalOfError } from '@/lib/history-refusal';
import type { LruStringCache } from '@/lib/lru-string-cache';
import { markVersionUnreadable } from '@/lib/unreadable-versions-store';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';

export const HISTORICAL_CONTENT_CACHE_LIMIT = 32;

export type TimelineDiffError =
  | { status: 'error'; diff: null; cause: 'offline' | 'failed' }
  | { status: 'error'; diff: null; cause: 'unavailable'; retrying: boolean }
  | { status: 'error'; diff: null; cause: 'unreadable' };

export type TimelineParentDiffError =
  | { status: 'parent-error'; diff: null; cause: 'failed' | 'unreadable'; after: string }
  | { status: 'parent-error'; diff: null; cause: 'unavailable'; retrying: boolean; after: string };

type UseTimelineEntryDiffResult =
  | { status: 'idle'; diff: null }
  | { status: 'loading'; diff: null }
  | (TimelineDiffError & { key: string })
  | (TimelineParentDiffError & { key: string })
  | {
      status: 'ready';
      key: string;
      identity: string;
      before: string;
      after: string;
      properties: FrontmatterDelta;
      identical: boolean;
    };

export function timelineEntryCacheKey(documentPath: string, version: string): string {
  return `${documentPath}\u0000${version}`;
}

export function timelineSnapshots(beforeRaw: string, afterRaw: string) {
  return {
    before: stripFrontmatter(beforeRaw).body,
    after: stripFrontmatter(afterRaw).body,
    properties: diffFrontmatter(beforeRaw, afterRaw),
  };
}

export type TimelineDiffBase = 'current' | 'previous';

function diffRequestKey(
  documentPath: string,
  version: string | null,
  base: TimelineDiffBase,
  parentVersion: string | null,
): string {
  return [documentPath, version ?? '', base, parentVersion ?? ''].join('\u0000');
}

function refusedDiff(cause: 'failed' | HistoryRefusal): TimelineDiffError {
  switch (cause) {
    case 'unreadable':
      return { status: 'error', diff: null, cause };
    case 'unavailable':
      return { status: 'error', diff: null, cause, retrying: isCloudBrain() };
    case 'failed':
      return { status: 'error', diff: null, cause };
  }
}

function retriesOnItsOwn(result: UseTimelineEntryDiffResult): boolean {
  if (result.status === 'parent-error') return result.cause === 'unavailable' && result.retrying;
  if (result.status !== 'error') return false;
  return result.cause === 'offline' || (result.cause === 'unavailable' && result.retrying);
}

export function useTimelineEntryDiff(
  version: string | null,
  documentPath: string,
  cache: LruStringCache,
  base: TimelineDiffBase,
  parentVersion: string | null,
): UseTimelineEntryDiffResult {
  const { activeProvider } = useDocumentContext();
  const [result, setResult] = useState<UseTimelineEntryDiffResult>({ status: 'idle', diff: null });

  const [retryGeneration, setRetryGeneration] = useState(0);
  const [settledGeneration, setSettledGeneration] = useState(0);
  const retryInFlight = settledGeneration !== retryGeneration;
  useCloudOfflineRetry(
    retriesOnItsOwn(result) && !retryInFlight ? cloudUnavailableOfflineCopy() : null,
    () => setRetryGeneration((generation) => generation + 1),
    diffRequestKey(documentPath, version, base, parentVersion),
  );
  const loadedRequestRef = useRef<string | null>(null);
  const providerRef = useRef(activeProvider);
  useEffect(() => {
    providerRef.current = activeProvider;
  });

  useEffect(() => {
    const request = diffRequestKey(documentPath, version, base, parentVersion);
    const backgroundRetry = loadedRequestRef.current === request;
    loadedRequestRef.current = request;
    const generation = retryGeneration;
    function settle(next: UseTimelineEntryDiffResult): void {
      setResult(next);
      setSettledGeneration(generation);
    }
    if (!version) {
      settle({ status: 'idle', diff: null });
      return;
    }

    const activeVersion = version;
    const resultKey = timelineEntryCacheKey(documentPath, activeVersion);
    let reader: ReturnType<typeof openDocumentVersionReader> | undefined;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, getBrainScopeSignal()]);
    if (!backgroundRetry) setResult({ status: 'loading', diff: null });

    async function fetchHistoricalContent(
      versionId: string,
    ): Promise<{ ok: true; content: string } | { ok: false; cause: 'failed' | HistoryRefusal }> {
      const key = timelineEntryCacheKey(documentPath, versionId);
      const cached = cache.get(key);
      if (cached !== undefined) return { ok: true, content: cached };
      let content: string;
      try {
        if (reader === undefined) reader = openDocumentVersionReader(documentPath, signal);
        const readVersion = await reader;
        ({ content } = await readVersion(versionId));
      } catch (error) {
        if (signal.aborted || isCloudNetworkError(error)) throw error;
        console.error('[timeline-diff] history fetch failed', {
          version: versionId,
          documentPath,
          error,
        });
        const refusal = historyRefusalOfError(error);
        if (refusal === 'unreadable') markVersionUnreadable(documentPath, versionId);
        return { ok: false, cause: refusal ?? 'failed' };
      }
      signal.throwIfAborted();
      cache.set(key, content);
      return { ok: true, content };
    }

    async function run() {
      try {
        const selected = fetchHistoricalContent(activeVersion);
        const previous =
          base === 'previous' && parentVersion ? fetchHistoricalContent(parentVersion) : null;
        previous?.catch(() => undefined);
        const versionContent = await selected;
        if (signal.aborted) return;
        if (!versionContent.ok) {
          settle({ ...refusedDiff(versionContent.cause), key: resultKey });
          return;
        }

        let beforeRaw: string;
        if (base === 'previous') {
          const parentContent = (await previous) ?? ({ ok: true, content: '' } as const);
          if (signal.aborted) return;
          if (!parentContent.ok) {
            const after = stripFrontmatter(versionContent.content).body;
            settle(
              parentContent.cause === 'unavailable'
                ? {
                    status: 'parent-error',
                    key: resultKey,
                    diff: null,
                    cause: 'unavailable',
                    retrying: isCloudBrain(),
                    after,
                  }
                : {
                    status: 'parent-error',
                    key: resultKey,
                    diff: null,
                    cause: parentContent.cause,
                    after,
                  },
            );
            return;
          }
          beforeRaw = parentContent.content;
        } else {
          const provider = providerRef.current;
          if (provider !== null) await syncPromise(documentPath, provider);
          if (signal.aborted) return;
          beforeRaw = provider?.document.getText('source').toString() ?? '';
        }

        const afterRaw = versionContent.content;
        const { before, after, properties } = timelineSnapshots(beforeRaw, afterRaw);
        settle({
          status: 'ready',
          key: resultKey,
          identity: diffRequestKey(documentPath, activeVersion, base, parentVersion),
          before,
          after,
          properties,
          identical: beforeRaw === afterRaw,
        });
      } catch (err) {
        if (!signal.aborted) {
          console.error('[timeline-diff] failed to load entry diff', {
            version: activeVersion,
            documentPath,
            base,
            err,
          });
          settle({
            status: 'error',
            key: resultKey,
            diff: null,
            cause: isCloudNetworkError(err) ? 'offline' : 'failed',
          });
        }
      }
    }

    run();
    return () => controller.abort();
  }, [version, documentPath, cache, base, parentVersion, retryGeneration]);

  if (
    result.status === 'ready' &&
    result.identity !== diffRequestKey(documentPath, version, base, parentVersion)
  )
    return { status: 'loading', diff: null };
  return result;
}
