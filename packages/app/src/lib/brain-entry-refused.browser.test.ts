import { PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { recordDocumentNavigations } from '@/test-utils/document-navigations.test-helper';
import { getBrainScope, setBrainDataPath, switchBrainScope } from './brain-scope';
import {
  getBrainSessionRevision,
  registerBrainSessionRecovery,
  reportBrainSessionEnded,
} from './brain-session-ended';
import { installClientFetchWrapper } from './client-fetch';
import { publicApiFetch } from './public-api-client';

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});
test('an expired member request uses the canonical data URL and returns through the account login to its document', async () => {
  const previousUrl = location.href;
  history.replaceState(history.state, '', '/acme/notes/~/meeting-notes');
  cleanup.push(() => history.replaceState(history.state, '', previousUrl));
  const navigations = recordDocumentNavigations();
  const requests: string[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL) => {
    requests.push(String(url));
    return new Response(null, { status: 401 });
  });
  installClientFetchWrapper({
    onBrainUnauthorized: reportBrainSessionEnded,
    getBrainSessionRevision,
  });
  setBrainDataPath('11111111-2222-4333-8444-555555555555');
  cleanup.push(registerBrainSessionRecovery({ save: async () => {}, resume: () => {} }));
  await window.fetch('/api/skills/installed');
  await vi.waitFor(() => expect(navigations.urls()).toHaveLength(1));
  expect(new URL(requests[0] ?? '').pathname).toBe(
    '/brains/11111111-2222-4333-8444-555555555555/api/skills/installed',
  );
  expect(getBrainScope().brainPath).toBe('/acme/notes');
  const destination = new URL(navigations.urls()[0] ?? '');
  expect(destination.pathname).toBe('/login');
  expect([...destination.searchParams]).toEqual([['next', '/acme/notes/~/meeting-notes']]);
});

test.each([
  '/v1/workspaces/acme/brains/notes/bootstrap',
  '/acme/notes/v1/brains/11111111-2222-4333-8444-555555555555/bootstrap',
])(
  'a Viewer action denial preserves brain collaboration, but concealed brain loss on %s requests a recheck',
  async (path) => {
    const previousUrl = location.href;
    history.replaceState(history.state, '', '/acme/notes/');
    cleanup.push(() => history.replaceState(history.state, '', previousUrl));
    const refused = vi.fn();
    let response = Response.json({ code: 'FORBIDDEN', message: 'can_edit' }, { status: 403 });
    vi.stubGlobal('fetch', async () => response);
    installClientFetchWrapper({ onBrainAccessRefused: refused });
    await window.fetch('/v1/brains/local/documents', { method: 'POST' });
    expect(refused).not.toHaveBeenCalled();
    response = Response.json(
      {
        code: 'NOT_FOUND',
        message: PUBLIC_API_BRAIN_NOT_FOUND_MESSAGE,
        data: { type: 'urn:openknowledge:error:not-found' },
      },
      { status: 404 },
    );
    await publicApiFetch('project')(path, {});
    expect(refused).toHaveBeenCalledOnce();
  },
);
