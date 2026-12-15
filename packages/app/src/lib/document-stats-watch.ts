import type { Text as YText } from 'yjs';
import { computeBodyStats, computePlainTextStats, type DocumentStats } from './document-stats';

const STATS_DEBOUNCE_MS = 300;
// precedent #project-scope-as-one-unit app-wide: keyed by a document's Y.Text, so an entry leaves with its project's documents.
const statsCache = new WeakMap<
  YText,
  { source: string; plainText: boolean; stats: DocumentStats }
>();

export function watchDocumentStats(
  ytext: YText,
  {
    plainText,
    onStats,
  }: { plainText: boolean; onStats: (stats: DocumentStats | 'pending') => void },
): () => void {
  const computeStats = plainText ? computePlainTextStats : computeBodyStats;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let worker: Worker | undefined;
  let workerFailed = false;
  let busy = false;
  let countDue = false;
  let revision = 0;
  let countShown = false;

  function show(nextStats: DocumentStats) {
    countShown = true;
    onStats(nextStats);
  }

  function countWhenDue() {
    timeout = undefined;
    compute();
  }

  function cachedStats(source: string) {
    const cached = statsCache.get(ytext);
    return cached?.source === source && cached.plainText === plainText ? cached.stats : undefined;
  }

  function publish(source: string, nextStats: DocumentStats) {
    statsCache.set(ytext, { source, plainText, stats: nextStats });
    show(nextStats);
  }

  function stopWorker() {
    if (!worker) return;
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
    worker = undefined;
  }

  function recover() {
    stopWorker();
    workerFailed = true;
    busy = false;
    countDue = false;
    console.warn('[document-stats] Worker unavailable, counting on the main thread');
    compute();
  }

  function compute() {
    const source = ytext.toString();
    const cached = cachedStats(source);
    if (cached) {
      show(cached);
    } else if (plainText || workerFailed) {
      publish(source, computeStats(source));
    } else if (busy) {
      countDue = true;
    } else {
      const submittedRevision = revision;
      try {
        if (!worker) {
          worker = new Worker(new URL('./document-stats.worker.ts', import.meta.url), {
            type: 'module',
          });
          worker.onerror = recover;
          worker.onmessageerror = recover;
        }
        const activeWorker = worker;
        worker.onmessage = (event: MessageEvent<DocumentStats>) => {
          if (worker !== activeWorker) return;
          busy = false;
          if (submittedRevision === revision) publish(source, event.data);
          if (countDue) {
            countDue = false;
            compute();
          }
        };
        busy = true;
        worker.postMessage(source);
      } catch {
        recover();
      }
    }
  }

  const cacheEntry = statsCache.get(ytext);
  const revealedStats =
    cacheEntry?.plainText === plainText ? cachedStats(ytext.toString()) : undefined;
  if (revealedStats) {
    show(revealedStats);
  } else {
    onStats('pending');
    timeout = setTimeout(countWhenDue, 0);
  }

  function handler() {
    revision++;
    countDue = false;
    if (countShown || timeout === undefined) {
      clearTimeout(timeout);
      timeout = setTimeout(countWhenDue, STATS_DEBOUNCE_MS);
    }
  }

  ytext.observe(handler);

  return () => {
    stopWorker();
    ytext.unobserve(handler);
    clearTimeout(timeout);
  };
}
