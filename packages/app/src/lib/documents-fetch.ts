import type { DocumentListEntry } from '@inkeep/openknowledge-core/schemas/api';
import {
  type BrainRequestScope,
  endedScopeRefusal,
  refuseEndedScope,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import { brainDirectoryScope } from './brain-directory-scope';
import type { BrainListing } from './brain-listing';
import { loadBrainListing } from './brain-listing-loader';
import { registerBrainScopeReset } from './brain-scope';
import { startDocumentListRequest } from './document-list-requests';
import { takeEarlyBrainListing } from './early-brain-data';
import {
  pagesCarriedFromSetup,
  pendingBrainListEntries,
  withPagesCarriedFromSetup,
} from './pending-brain-pages';
import { presentedPendingBrain } from './pending-brain-presentation';
import { readSavedPageList } from './saved-page-list';

export interface DocumentListing {
  readonly entries: readonly DocumentListEntry[];
  readonly request: number;
  readonly listed: BrainListing | null;
}

let lastListing: { scope: string; request: number; entries: readonly DocumentListEntry[] } | null =
  null;

let inflight: {
  scope: string;
  promise: Promise<DocumentListing>;
  controller: AbortController;
} | null = null;

function withCarriedPages(
  listed: readonly DocumentListEntry[],
  carried: readonly DocumentListEntry[],
): readonly DocumentListEntry[] {
  return withPagesCarriedFromSetup(listed, carried, (entry) =>
    entry.kind === 'document' ? (entry.documentPath ?? null) : null,
  );
}

export async function savedDocumentListing(): Promise<readonly DocumentListEntry[] | null> {
  const carried = pagesCarriedFromSetup();
  const saved = await readSavedPageList();
  return saved === null ? null : withCarriedPages(saved.entries, await carried);
}

export function fetchDocumentListShared(
  options: { readonly fresh?: boolean; readonly scope?: BrainRequestScope } = {},
): Promise<DocumentListing> {
  const requestScope = options.scope ?? takeBrainRequestScope();
  if (requestScope.signal.aborted) return Promise.reject(endedScopeRefusal());
  const scope = brainDirectoryScope();
  if (inflight?.scope === scope && options.fresh !== true) return inflight.promise;
  if (inflight?.scope !== scope) inflight?.controller.abort();
  const controller = new AbortController();
  const request = startDocumentListRequest();
  const pendingBrain = presentedPendingBrain();
  const carried = pagesCarriedFromSetup();
  const readFromServer = async () => {
    const { listBrainEntries } = await loadBrainListing();
    refuseEndedScope(requestScope);
    const early =
      !options.fresh && options.scope === undefined && requestScope.brain?.kind === 'cloud'
        ? await takeEarlyBrainListing(requestScope.brain.brain.brainId, controller.signal)
        : null;
    const listed =
      early ??
      (await listBrainEntries(
        { recursive: true },
        controller.signal,
        requestScope,
        options.scope === undefined ? readSavedPageList : undefined,
      ));
    return { entries: withCarriedPages(listed.entries, await carried), listed };
  };
  const pending = (async (): Promise<DocumentListing> => {
    const { entries, listed } =
      pendingBrain === null
        ? await readFromServer()
        : { entries: await pendingBrainListEntries(pendingBrain), listed: null };
    if (
      !controller.signal.aborted &&
      !requestScope.signal.aborted &&
      (lastListing?.scope !== scope || lastListing.request < request)
    )
      lastListing = { scope, request, entries };
    return { entries, request, listed };
  })();
  inflight = { scope, promise: pending, controller };
  void pending.then(
    () => {
      if (inflight?.promise === pending) inflight = null;
    },
    () => {
      if (inflight?.promise === pending) inflight = null;
    },
  );
  return pending;
}

export function lastDocumentListing(): readonly DocumentListEntry[] {
  return lastListing?.scope === brainDirectoryScope() ? lastListing.entries : [];
}

function resetDocumentListing(): void {
  inflight = null;
  lastListing = null;
}

registerBrainScopeReset(resetDocumentListing);

export { resetDocumentListing as __resetDocumentListInflightForTests };
