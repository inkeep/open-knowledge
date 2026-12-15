import type { Document, Hocuspocus } from '@hocuspocus/server';

type ForcedUnloadHost = Pick<Hocuspocus, 'documents' | 'shouldUnloadDocument' | 'unloadDocument'>;

type ForceRequests = Map<Document, Set<() => boolean>>;

const installed = new WeakMap<ForcedUnloadHost, ForceRequests>();

function forceRequestsOf(hocuspocus: ForcedUnloadHost): ForceRequests {
  const present = installed.get(hocuspocus);
  if (present) return present;
  const requests: ForceRequests = new Map();
  const shouldUnload = hocuspocus.shouldUnloadDocument.bind(hocuspocus);
  hocuspocus.shouldUnloadDocument = (document) => {
    const pending = requests.get(document);
    if (pending) return [...pending].some((isCurrent) => isCurrent());
    return shouldUnload(document);
  };
  installed.set(hocuspocus, requests);
  return requests;
}

export function isForcedUnload(hocuspocus: ForcedUnloadHost, document: Document): boolean {
  return installed.get(hocuspocus)?.has(document) ?? false;
}

export async function forceUnloadCurrentDocument(
  hocuspocus: ForcedUnloadHost,
  document: Document,
): Promise<void> {
  const requests = forceRequestsOf(hocuspocus);
  const request = () => hocuspocus.documents.get(document.name) === document;
  const pending = requests.get(document) ?? new Set<() => boolean>();
  pending.add(request);
  requests.set(document, pending);
  try {
    await hocuspocus.unloadDocument(document);
  } finally {
    pending.delete(request);
    if (pending.size === 0) requests.delete(document);
  }
}
