import {
  classifyPublicApiError,
  knownRows,
  PAGE_LIMIT_MAX,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import type { DocNoticeListed } from '@inkeep/openknowledge-core/schemas/api';
import { createContext, type ReactNode, use, useEffect, useState } from 'react';
import { isTransientFailure } from '@/lib/data/resource-error';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { connectLocalApi } from '@/lib/local-api-client';
import { abortableDelay } from '@/lib/publish/abortable-delay';
import { compareTimes } from '@/lib/time';

const DOC_NOTICES_REQUEST_TIMEOUT_MS = 5_000;
export const DOC_NOTICES_PAGE_TRIES = 3;
export const DOC_NOTICES_PAGE_RETRY_MS = 1_000;

function connectDocNoticesApi() {
  return connectLocalApi({ validation: 'full', timeoutMs: DOC_NOTICES_REQUEST_TIMEOUT_MS });
}

export type KnownDocNotice = Exclude<DocNoticeListed, { kind: 'unknown' }>;

interface DocNoticesRead {
  readonly notices: DocNoticeListed[];
  readonly complete: boolean;
}

function warnNoticesUnread(err: unknown) {
  const failure = classifyPublicApiError(err);
  console.warn(
    JSON.stringify({
      event: 'doc-notices-fetch-failed',
      status: failure.status ?? null,
      code: failure.code ?? null,
      detail: err instanceof Error ? err.message : String(err),
    }),
  );
}

async function withPageRetries<Page>(
  read: () => Promise<Page>,
  signal: AbortSignal | undefined,
): Promise<Page> {
  for (let tried = 1; ; tried++) {
    try {
      signal?.throwIfAborted();
      return await read();
    } catch (err) {
      const { source, status } = classifyPublicApiError(err);
      const transient = isTransientFailure({ status: status ?? null, source });
      if (signal?.aborted || tried >= DOC_NOTICES_PAGE_TRIES || !transient) throw err;
      await abortableDelay(DOC_NOTICES_PAGE_RETRY_MS, signal);
    }
  }
}

async function readDocNotices(signal?: AbortSignal): Promise<DocNoticesRead | null> {
  const notices: DocNoticeListed[] = [];
  let answered = false;
  try {
    const api = await connectDocNoticesApi();
    if (api === undefined) return { notices, complete: true };
    const pages = paginate(
      async (input) => {
        const page = await withPageRetries(
          () => api.docNotices.list(input, signal === undefined ? {} : { signal }),
          signal,
        );
        answered = true;
        return page;
      },
      { limit: PAGE_LIMIT_MAX },
    );
    for await (const notice of pages) notices.push(notice);
    return { notices, complete: true };
  } catch (err) {
    if (signal?.aborted) return null;
    warnNoticesUnread(err);
    return answered ? { notices, complete: false } : null;
  }
}

export async function fetchDocNotices(): Promise<DocNoticeListed[] | null> {
  const read = await readDocNotices();
  return read?.complete ? read.notices : null;
}

export async function dismissDocNotice(docName: string, id: string): Promise<boolean> {
  try {
    const api = await connectDocNoticesApi();
    if (api === undefined) return false;
    const { dismissed } = await api.docNotices.dismiss({ path: docName, id });
    return dismissed;
  } catch (err) {
    console.warn(
      JSON.stringify({
        event: 'doc-notice-dismiss-failed',
        detail: err instanceof Error ? err.message : String(err),
      }),
    );
    return false;
  }
}

interface NoticesByDocName {
  readonly known: ReadonlyMap<string, readonly KnownDocNotice[]>;
  readonly unknownPaths: ReadonlySet<string | null>;
}

interface DocNoticesContextValue {
  byDocName: NoticesByDocName;
  dismiss: (notice: KnownDocNotice) => void;
}

const DocNoticesContext = createContext<DocNoticesContextValue | null>(null);

const NO_NOTICES: readonly KnownDocNotice[] = [];

function heldNoticeFirst(a: KnownDocNotice, b: KnownDocNotice): number {
  return Number(b.kind === 'save_held') - Number(a.kind === 'save_held');
}

function latestEventFirst(a: KnownDocNotice, b: KnownDocNotice): number {
  return heldNoticeFirst(a, b) || compareTimes(b.lastAt, a.lastAt);
}

function withNoticesRead(
  shown: NoticesByDocName,
  read: readonly KnownDocNotice[],
): KnownDocNotice[] {
  const readIds = new Set(read.map((notice) => notice.id));
  return [...[...shown.known.values()].flat().filter((notice) => !readIds.has(notice.id)), ...read];
}

function indexByDocName(
  notices: readonly KnownDocNotice[],
  unknownPaths: ReadonlySet<string | null>,
): NoticesByDocName {
  const byDocName = new Map<string, KnownDocNotice[]>();
  for (const notice of notices) {
    const forDoc = byDocName.get(notice.path) ?? [];
    forDoc.push(notice);
    byDocName.set(notice.path, forDoc);
  }
  for (const forDoc of byDocName.values()) {
    forDoc.sort(latestEventFirst);
  }
  return { known: byDocName, unknownPaths };
}

export function DocNoticesProvider({
  children,
  enabled = true,
}: {
  children: ReactNode;
  enabled?: boolean;
}) {
  return enabled ? (
    <BrainDocNoticesProvider>{children}</BrainDocNoticesProvider>
  ) : (
    <DocNoticesContext value={null}>{children}</DocNoticesContext>
  );
}

function noticeReader(publish: (update: (shown: NoticesByDocName) => NoticesByDocName) => void) {
  let reading: AbortController | null = null;
  let stopped = false;
  const dismissing = new Set<string>();
  const refresh = (): void => {
    if (stopped) return;
    reading?.abort();
    const current = new AbortController();
    reading = current;
    void readDocNotices(current.signal).then((read) => {
      if (read === null || current.signal.aborted) return;
      const notices = knownRows(read.notices).filter((notice) => !dismissing.has(notice.id));
      const paths = new Set<string | null>();
      for (const notice of read.notices) {
        if (notice.kind !== 'unknown') continue;
        const path = notice.raw.path;
        paths.add(typeof path === 'string' && path.length > 0 ? path : null);
      }
      publish((shown) =>
        read.complete
          ? indexByDocName(notices, paths)
          : indexByDocName(
              withNoticesRead(shown, notices),
              new Set([...shown.unknownPaths, ...paths]),
            ),
      );
    });
  };
  const dismissed = (notice: KnownDocNotice, settle: Promise<boolean>) => {
    dismissing.add(notice.id);
    void settle.then(() => {
      dismissing.delete(notice.id);
      refresh();
    });
  };
  const start = () => {
    stopped = false;
    refresh();
  };
  const stop = () => {
    stopped = true;
    reading?.abort();
  };
  return { start, refresh, stop, dismissed };
}

function BrainDocNoticesProvider({ children }: { children: ReactNode }) {
  const [byDocName, setByDocName] = useState<NoticesByDocName>(() => indexByDocName([], new Set()));
  const [reader] = useState(() => noticeReader(setByDocName));

  function dismiss(notice: KnownDocNotice) {
    setByDocName((previous) => {
      const next = new Map(previous.known);
      const remaining = (next.get(notice.path) ?? NO_NOTICES).filter(
        (shown) => shown.id !== notice.id,
      );
      if (remaining.length === 0) next.delete(notice.path);
      else next.set(notice.path, remaining);
      return { ...previous, known: next };
    });
    reader.dismissed(notice, dismissDocNotice(notice.path, notice.id));
  }

  useEffect(() => {
    reader.start();
    const unsubscribe = subscribeToDocumentsChanged((channels) => {
      if (channels.includes('sync-status')) reader.refresh();
    });
    return () => {
      unsubscribe();
      reader.stop();
    };
  }, [reader]);

  return <DocNoticesContext value={{ byDocName, dismiss }}>{children}</DocNoticesContext>;
}

export function useDocNotices(docName: string | null): {
  notices: readonly KnownDocNotice[];
  hasUnknownNotice: boolean;
  dismiss: (notice: KnownDocNotice) => void;
} {
  const value = use(DocNoticesContext);
  if (value === null || docName === null)
    return { notices: NO_NOTICES, hasUnknownNotice: false, dismiss: () => {} };
  const { known, unknownPaths } = value.byDocName;
  return {
    notices: known.get(docName) ?? NO_NOTICES,
    hasUnknownNotice: unknownPaths.has(null) || unknownPaths.has(docName),
    dismiss: value.dismiss,
  };
}
