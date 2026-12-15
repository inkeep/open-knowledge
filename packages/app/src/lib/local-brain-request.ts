import { BRAIN_ID_HEADER, BRAIN_ID_QUERY_PARAM } from '@inkeep/openknowledge-core/public-api';
import type { LocalPageServer } from './brain-scope';

export function nameLocalBrainRequest(init: RequestInit, brainId: string): RequestInit {
  const headers = new Headers(init.headers);
  headers.set(BRAIN_ID_HEADER, brainId);
  return { ...init, headers, redirect: init.redirect === 'manual' ? 'manual' : 'error' };
}

export function nameLocalBrainSocket(url: URL, server: LocalPageServer | undefined): void {
  if (server?.brainId !== undefined && url.origin === server.origin.replace(/^http/, 'ws'))
    url.searchParams.set(BRAIN_ID_QUERY_PARAM, server.brainId);
}
