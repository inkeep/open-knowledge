import { isManagedArtifactDocName } from '@inkeep/openknowledge-core/constants/cc1';
import {
  classifyPublicApiError,
  PAGE_LIMIT_MAX,
  paginate,
} from '@inkeep/openknowledge-core/public-api';
import type { DocNoticeListed } from '@inkeep/openknowledge-core/schemas/api';
import { createContext, type ReactNode, use, useEffect, useState } from 'react';
import { isTransientFailure } from '@/lib/data/resource-error';
import { filePathToDocName } from '@/lib/doc-hash';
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

function noticeDocName(path: string): string {
  return isManagedArtifactDocName(path) ? path : filePathToDocName(path);
}

export async function dismissDocNotice(path: string, id: string): Promise<boolean> {
  try {
    const api = await connectDocNoticesApi();
    if (api === undefined) return false;
    if ((await api.docNotices.dismiss({ path, id })).dismissed) return true;
    const notices = paginate((input) => api.docNotices.list(input), { limit: PAGE_LIMIT_MAX });
    for await (const current of notices) {
      if (current.id !== id) continue;
      if (current.path === path || noticeDocName(current.path) !== noticeDocName(path))
        return false;
      return (await api.docNotices.dismiss({ path: current.path, id })).dismissed;
    }
    return false;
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

type NoticesByDocName = ReadonlyMap<string, readonly DocNoticeListed[]>;

interface DocNoticesContextValue {
  byDocName: NoticesByDocName;
  dismiss: (notice: DocNoticeListed) => void;
}

const DocNoticesContext = createContext<DocNoticesContextValue | null>(null);

const NO_NOTICES: readonly DocNoticeListed[] = [];

function heldNoticeFirst(a: DocNoticeListed, b: DocNoticeListed): number {
  return Number(b.kind === 'save_held') - Number(a.kind === 'save_held');
}

function latestEventFirst(a: DocNoticeListed, b: DocNoticeListed): number {
  return heldNoticeFirst(a, b) || compareTimes(b.lastAt, a.lastAt);
}

function withNoticesRead(
  shown: NoticesByDocName,
  read: readonly DocNoticeListed[],
): DocNoticeListed[] {
  const readIds = new Set(read.map((notice) => notice.id));
  return [...[...shown.values()].flat().filter((notice) => !readIds.has(notice.id)), ...read];
}

function indexByDocName(notices: readonly DocNoticeListed[]): NoticesByDocName {
  const byDocName = new Map<string, DocNoticeListed[]>();
  for (const notice of notices) {
    const docName = noticeDocName(notice.path);
    const forDoc = byDocName.get(docName) ?? [];
    forDoc.push(notice);
    byDocName.set(docName, forDoc);
  }
  for (const forDoc of byDocName.values()) {
    forDoc.sort(latestEventFirst);
  }
  return byDocName;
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
      const notices = read.notices.filter((notice) => !dismissing.has(notice.id));
      if (!read.complete) {
        publish((shown) => indexByDocName(withNoticesRead(shown, notices)));
        return;
      }
      publish(() => indexByDocName(notices));
    });
  };
  const dismissed = (notice: DocNoticeListed, settle: Promise<boolean>) => {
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
  const [byDocName, setByDocName] = useState<NoticesByDocName>(() => new Map());
  const [reader] = useState(() => noticeReader(setByDocName));

  function dismiss(notice: DocNoticeListed) {
    const docName = noticeDocName(notice.path);
    setByDocName((previous) => {
      const next = new Map(previous);
      const remaining = (next.get(docName) ?? NO_NOTICES).filter((shown) => shown.id !== notice.id);
      if (remaining.length === 0) next.delete(docName);
      else next.set(docName, remaining);
      return next;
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
  notices: readonly DocNoticeListed[];
  dismiss: (notice: DocNoticeListed) => void;
} {
  const value = use(DocNoticesContext);
  if (value === null || docName === null) return { notices: NO_NOTICES, dismiss: () => {} };
  return { notices: value.byDocName.get(docName) ?? NO_NOTICES, dismiss: value.dismiss };
}
