import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { accountAnswerFor, brainAnswerFor } from '@/lib/brain-role-principal.test-helper';
import { usePrincipalReadiness } from './principal-reader';
import type { ProviderPool } from './provider-pool';
import { tabSessionId } from './tab-identity';

const me: Principal = {
  id: 'me',
  display_name: 'Me',
  display_email: 'me@example.test',
  displayName: 'Me',
  displayEmail: 'me@example.test',
  source: 'authenticated',
  createdAt: '2026-01-01T00:00:00.000Z',
  ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
};

function fakePool() {
  const setTabIdentity = vi.fn<ProviderPool['setTabIdentity']>();
  return { pool: { setTabIdentity } as unknown as ProviderPool, setTabIdentity };
}

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

test('a principal the brain already bound becomes known and names this tab to the pool', async () => {
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000003');
  bindBrowserBrainPrincipal(me);
  const { pool, setTabIdentity } = fakePool();

  const { result } = renderHook(() => usePrincipalReadiness(pool, undefined));

  await waitFor(() => expect(result.current.state.kind).toBe('known'));
  expect(setTabIdentity).toHaveBeenCalledWith({ principalId: 'me', tabSessionId });
});

test('a read-only document keeps its own principal and reads nothing, even with another principal bound', async () => {
  setBrowserBrainId('0195ca00-0000-7000-8000-000000000004');
  bindBrowserBrainPrincipal({ ...me, id: 'someone-else' });
  const { pool, setTabIdentity } = fakePool();

  const { result } = renderHook(() => usePrincipalReadiness(pool, me));
  await act(async () => {
    await Promise.resolve();
  });

  expect(result.current.state).toEqual({ kind: 'known', principal: me });
  expect(setTabIdentity).not.toHaveBeenCalled();
});

test('unmounting cancels a pending principal request and a new editor reads its own principal', async () => {
  const brainId = '0195ca00-0000-7000-8000-000000000005';
  setBrowserBrainId(brainId);
  const pageUrl = location.href;
  history.replaceState(null, '', `/projects/${brainId}/`);
  onTestFinished(() => history.replaceState(null, '', pageUrl));
  const firstRequest = Promise.withResolvers<Request>();
  const firstReply = Promise.withResolvers<Response>();
  const pageFetch = window.fetch;
  let firstRead = true;
  window.fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname } = new URL(request.url);
    if (pathname === '/v1/me') return Response.json(accountAnswerFor(me));
    if (pathname !== `/v1/brains/${brainId}`) return pageFetch(input, init);
    if (!firstRead) return Response.json(brainAnswerFor(brainId, me));
    firstRead = false;
    firstRequest.resolve(request);
    return firstReply.promise;
  };
  onTestFinished(() => {
    window.fetch = pageFetch;
    firstReply.resolve(Response.json(brainAnswerFor(brainId, me)));
  });

  const firstPool = fakePool().pool;
  const first = renderHook(() => usePrincipalReadiness(firstPool, undefined));
  const request = await firstRequest.promise;
  first.unmount();

  const { pool } = fakePool();
  const second = renderHook(() => usePrincipalReadiness(pool, undefined));
  await waitFor(() =>
    expect(second.result.current.state).toEqual({
      kind: 'known',
      principal: { ...me, createdAt: expect.any(String) },
    }),
  );
  expect(request.signal.aborted).toBe(true);
});
