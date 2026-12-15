import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { notifyConnectionRecovered } from '@/lib/connectivity-retry';
import type { AsyncState } from './use-skills';

const OFFLINE = 'Not available offline. This will load when you reconnect.';
const CLOUD_BRAIN = '0195ca00-0000-7000-8000-000000000001';
const CLOUD_PATH = `/projects/${CLOUD_BRAIN}/`;
let failure: Error | null;

beforeEach(() => {
  vi.resetModules();
  window.history.replaceState(null, '', '/');
  failure = new TypeError('Failed to fetch');
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      if (failure) throw failure;
      return Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
    }),
  );
});
afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

async function mount(brainKnown = true) {
  const capabilities = await import('@/lib/brain-capabilities');
  const { setAdvertisedServerCapabilities } = await import('@/lib/server-capabilities-store');
  setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
  capabilities.setBrowserBrainId(
    brainKnown && window.location.pathname === CLOUD_PATH ? CLOUD_BRAIN : null,
  );
  const skills = await import('./use-skills');
  function Loader() {
    const state: AsyncState<unknown> = skills.useSkills();
    return <p>{state.status === 'error' ? state.message : state.status}</p>;
  }
  render(<Loader />);
}

describe('skills offline loading', () => {
  test('cloud network failure shows plain copy and reloads on reconnect', async () => {
    window.history.replaceState(null, '', CLOUD_PATH);
    await mount();
    expect(await screen.findByText(OFFLINE)).toBeTruthy();
    failure = null;
    await act(async () => notifyConnectionRecovered());
    expect(await screen.findByText('ready', {}, { timeout: 1_900 })).toBeTruthy();
    expect(screen.queryByText(OFFLINE)).toBeNull();
  });
  test.each([false, true])(
    'local/non-network errors retain the original message (cloud: %s)',
    async (cloud) => {
      if (cloud) {
        window.history.replaceState(null, '', CLOUD_PATH);
        failure = new Error('Permission denied');
      }
      await mount();
      expect(await screen.findByText(cloud ? 'Permission denied' : 'Failed to fetch')).toBeTruthy();
      expect(screen.queryByText(OFFLINE)).toBeNull();
      const attempts = vi.mocked(fetch).mock.calls.length;
      act(() => notifyConnectionRecovered());
      await waitFor(() => expect(vi.mocked(fetch).mock.calls.length).toBe(attempts));
    },
  );
});
