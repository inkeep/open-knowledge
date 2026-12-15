import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { focusManager, onlineManager } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../brain-capabilities';
import { enterBrain, switchBrainScope } from '../brain-scope';
import { bindSystemChannel } from '../system-channel-liveness';
import { installClients } from './clients/installed-clients';
import { createWebClients } from './clients/web-clients';
import { queryClient } from './query-client';
import {
  days,
  defineResource,
  endAccountSession,
  invalidateResource,
  isResourceFresh,
  loadResource,
  readResource,
  seconds,
  useResource,
  useResourceQuery,
} from './resource';
import { ResourceError } from './resource-error';

const fetchNames = vi.fn<(context: { signal: AbortSignal }, team: string) => Promise<string[]>>();
const fetchNotes = vi.fn<() => Promise<string[]>>();
let notesAvailable = true;

const teamNames = defineResource<string[], [string]>({
  name: 'team-names',
  version: 1,
  scope: 'project',
  fresh: seconds(60),
  fetch: (context, team) => fetchNames(context, team),
  persist: { maxAge: days(7), schema: z.array(z.string()) },
});

const notesSchema = z.array(z.string());

const brainNotes = defineResource<string[]>({
  name: 'project-notes',
  version: 1,
  scope: 'project',
  available: () => notesAvailable,
  fetch: () => fetchNotes(),
  persist: { maxAge: days(7), schema: notesSchema },
});

const SERVER = parseCloudServer('https://app.openknowledge.com');
const CLOUD_BRAINS: Record<string, string> = {
  'project-a': '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  'project-b': '6fa459ea-ee8a-4ca4-894e-db77e160355e',
};

function signInAs(principalId: string, projectId = 'project-a'): void {
  const brainId = parseCloudBrainId(CLOUD_BRAINS[projectId] ?? '');
  if (SERVER === undefined || brainId === undefined)
    throw new Error('the fixture brain was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: principalId },
      workspaceId: 'wsp_9z8y',
      brainId,
    },
    name: projectId,
  });
  setBrowserBrainId(null);
  setBrowserBrainId(projectId);
  bindBrowserBrainPrincipal({
    id: principalId,
    display_name: principalId,
    display_email: '',
    displayName: principalId,
    displayEmail: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function storedKeys(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '');
}

function overloaded(retryAfterMs?: number): ResourceError {
  return new ResourceError('busy', { status: 503, source: 'api', retryAfterMs });
}

beforeAll(() => {
  if (SERVER === undefined) throw new Error('the fixture server was refused');
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
});

beforeEach(() => {
  localStorage.clear();
  signInAs('ada');
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  queryClient.clear();
  fetchNames.mockReset();
  fetchNotes.mockReset();
  notesAvailable = true;
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
  localStorage.clear();
  vi.restoreAllMocks();
});

describe('resource scope', () => {
  test('a value fetched for one account or brain is never read under another', async () => {
    fetchNames.mockResolvedValue(['Ada']);
    expect(await loadResource(teamNames, {}, 'design')).toEqual(['Ada']);

    signInAs('grace');
    expect(readResource(teamNames, 'design')).toBeUndefined();
    signInAs('ada', 'project-b');
    expect(readResource(teamNames, 'design')).toBeUndefined();
    signInAs('ada');
    expect(readResource(teamNames, 'design')).toEqual(['Ada']);
    expect(readResource(teamNames, 'research')).toBeUndefined();
  });

  test('a load whose account changes before the answer arrives returns nothing', async () => {
    let release!: (names: string[]) => void;
    fetchNames.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const pending = loadResource(teamNames, {}, 'design');
    await vi.waitFor(() => expect(fetchNames).toHaveBeenCalled());
    signInAs('grace');
    release(['Ada']);
    expect(await pending).toBeUndefined();
    expect(storedKeys()).toEqual([]);
  });
});

describe('resource freshness', () => {
  test('a loaded value is fresh for its declared window and stale after it', async () => {
    fetchNames.mockResolvedValue(['Ada']);
    await loadResource(teamNames, {}, 'design');
    expect(isResourceFresh(teamNames, 'design')).toBe(true);

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + seconds(61));
    expect(isResourceFresh(teamNames, 'design')).toBe(false);
    await loadResource(teamNames, {}, 'design');
    expect(fetchNames).toHaveBeenCalledTimes(2);
  });
});

describe('the resource hook', () => {
  test('the last reader unmounting does not cancel a load an editor plugin is waiting on', async () => {
    let release!: (notes: string[]) => void;
    fetchNotes.mockImplementation(() => new Promise((resolve) => (release = resolve)));
    const reader = renderHook(() => useResource(brainNotes, {}));
    await waitFor(() => expect(fetchNotes).toHaveBeenCalledOnce());
    const loaded = loadResource(brainNotes, {});

    reader.unmount();
    await act(async () => release(['plan']));

    expect(await loaded).toEqual(['plan']);
    expect(readResource(brainNotes)).toEqual(['plan']);
    expect(fetchNotes).toHaveBeenCalledOnce();
  });

  test('an unavailable resource is neither fetched nor returned', async () => {
    fetchNotes.mockResolvedValue(['plan']);
    await loadResource(brainNotes, {});
    notesAvailable = false;
    const { result } = renderHook(() => useResource(brainNotes, {}));
    const query = renderHook(() => useResourceQuery(brainNotes, {}));

    expect(result.current).toBeUndefined();
    expect(query.result.current.data).toBeUndefined();
    expect(readResource(brainNotes)).toBeUndefined();
    expect(await loadResource(brainNotes, {})).toBeUndefined();
    expect(fetchNotes).toHaveBeenCalledOnce();
  });

  test('a reader moves to the new account when the principal changes', async () => {
    fetchNotes.mockResolvedValueOnce(['ada notes']).mockResolvedValueOnce(['grace notes']);
    const { result } = renderHook(() => useResource(brainNotes, {}));
    await waitFor(() => expect(result.current).toEqual(['ada notes']));

    act(() => signInAs('grace'));
    await waitFor(() => expect(result.current).toEqual(['grace notes']));
  });
});

describe('the resource query hook', () => {
  test('exposes the load state, the failure and a refetch beside the value', async () => {
    fetchNotes.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(['plan']);
    const { result } = renderHook(() => useResourceQuery(brainNotes, {}));
    expect(result.current.isLoading).toBe(true);

    await waitFor(() => expect(result.current.error).toBeInstanceOf(Error));
    expect(result.current.data).toBeUndefined();
    await act(async () => {
      await result.current.refetch();
    });

    await waitFor(() => expect(result.current.data).toEqual(['plan']));
    expect(result.current.error).toBeNull();
  });

  test('a disabled query loads nothing', async () => {
    const { result } = renderHook(() => useResourceQuery(brainNotes, { enabled: false }));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(result.current.data).toBeUndefined();
    expect(fetchNotes).not.toHaveBeenCalled();
  });

  test('a window return refetches stale data unless a live change channel already covers it', async () => {
    const linked = vi.fn(async () => ['linked']);
    const plain = vi.fn(async () => ['plain']);
    const pushed = defineResource({
      name: 'pushed-names',
      version: 1,
      scope: 'app',
      fresh: 0,
      channels: ['files'],
      fetch: linked,
    });
    const polled = defineResource({
      name: 'polled-names',
      version: 1,
      scope: 'app',
      fresh: 0,
      fetch: plain,
    });
    const channel = bindSystemChannel(() => true);
    channel.live();
    try {
      renderHook(() => [useResourceQuery(pushed, {}), useResourceQuery(polled, {})]);
      await waitFor(() => expect(linked).toHaveBeenCalledOnce());
      await waitFor(() => expect(plain).toHaveBeenCalledOnce());

      act(() => focusManager.setFocused(false));
      act(() => focusManager.setFocused(true));

      await waitFor(() => expect(plain).toHaveBeenCalledTimes(2));
      expect(linked).toHaveBeenCalledOnce();
    } finally {
      focusManager.setFocused(undefined);
      channel.release();
    }
  });
});

describe('resource invalidation', () => {
  test('without parameters it marks every parameter set stale, with them only that one', async () => {
    fetchNames.mockImplementation(async (_context, team) => [team]);
    await loadResource(teamNames, {}, 'design');
    await loadResource(teamNames, {}, 'research');

    await invalidateResource(teamNames, 'design');
    expect(isResourceFresh(teamNames, 'design')).toBe(false);
    expect(isResourceFresh(teamNames, 'research')).toBe(true);

    await invalidateResource(teamNames);
    expect(isResourceFresh(teamNames, 'research')).toBe(false);
  });

  test('a mounted reader refetches once its resource is invalidated', async () => {
    fetchNotes.mockResolvedValueOnce(['plan']).mockResolvedValueOnce(['plan', 'notes']);
    const { result } = renderHook(() => useResource(brainNotes, {}));
    await waitFor(() => expect(result.current).toEqual(['plan']));

    await act(async () => invalidateResource(brainNotes));

    await waitFor(() => expect(result.current).toEqual(['plan', 'notes']));
  });
});

describe('reconnecting', () => {
  test('a stale value a reader shows is refetched when the network comes back', async () => {
    fetchNotes.mockResolvedValueOnce(['plan']).mockResolvedValueOnce(['plan', 'notes']);
    const { result } = renderHook(() => useResource(brainNotes, {}));
    await waitFor(() => expect(result.current).toEqual(['plan']));

    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + seconds(11));
    act(() => onlineManager.setOnline(false));
    act(() => onlineManager.setOnline(true));

    await waitFor(() => expect(result.current).toEqual(['plan', 'notes']));
  });
});

describe('resource retry', () => {
  test('a retry waiting when the account session ends never sends its request', async () => {
    vi.useFakeTimers();
    try {
      fetchNames.mockRejectedValueOnce(overloaded(2_000)).mockResolvedValueOnce(['Ada']);
      const pending = loadResource(teamNames, {}, 'design').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      endAccountSession();
      await vi.advanceTimersByTimeAsync(2_000);

      expect(await pending).toBeInstanceOf(Error);
      expect(fetchNames).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test('retries one overloaded answer after the server-provided delay', async () => {
    vi.useFakeTimers();
    try {
      fetchNames.mockRejectedValueOnce(overloaded(2_000)).mockResolvedValueOnce(['Ada']);
      const pending = loadResource(teamNames, {}, 'design');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(fetchNames).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pending).toEqual(['Ada']);
      expect(fetchNames).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  test.each([
    ['a second overloaded answer', [overloaded(0), overloaded(0)], 2],
    ['a pause longer than five seconds', [overloaded(30_000)], 1],
    ['a refusal', [new ResourceError('no', { status: 403, source: 'api' })], 1],
    ['an unreadable answer', [new Error('bad shape')], 1],
  ])('gives up on %s', async (_label, errors, calls) => {
    for (const error of errors) fetchNames.mockRejectedValueOnce(error);
    await expect(loadResource(teamNames, {}, 'design')).rejects.toThrow();
    expect(fetchNames).toHaveBeenCalledTimes(calls);
  });

  test.each([429, 502, 504])('retries one %i answer', async (status) => {
    fetchNames
      .mockRejectedValueOnce(new ResourceError('busy', { status, source: 'api', retryAfterMs: 0 }))
      .mockResolvedValueOnce(['Ada']);
    expect(await loadResource(teamNames, {}, 'design')).toEqual(['Ada']);
    expect(fetchNames).toHaveBeenCalledTimes(2);
  });

  test('does not retry a request the client never sent', async () => {
    fetchNames.mockRejectedValueOnce(
      new ResourceError('not connected', { status: null, source: 'client', retryAfterMs: 0 }),
    );
    await expect(loadResource(teamNames, {}, 'design')).rejects.toThrow();
    expect(fetchNames).toHaveBeenCalledOnce();
  });

  test('does not retry into another brain, and the load returns nothing', async () => {
    fetchNames.mockImplementationOnce(async () => {
      signInAs('ada', 'project-b');
      throw overloaded(0);
    });
    expect(await loadResource(teamNames, {}, 'design')).toBeUndefined();
    expect(fetchNames).toHaveBeenCalledOnce();
  });

  test('retries a request that never reached the server', async () => {
    fetchNames
      .mockRejectedValueOnce(
        new ResourceError('offline', { status: null, source: 'transport', retryAfterMs: 0 }),
      )
      .mockResolvedValueOnce(['Ada']);
    expect(await loadResource(teamNames, {}, 'design')).toEqual(['Ada']);
    expect(fetchNames).toHaveBeenCalledTimes(2);
  });
});
