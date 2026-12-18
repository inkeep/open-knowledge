import {
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { settingsKeys } from '@/lib/data/settings-keys';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { rereadDelay, useWorkspaceAccess } from '@/lib/workspace-access-notice';
import type { WorkspaceAccess } from '@/settings/sections/billing-view';
import { structuredConsoleLines } from '@/test-utils/structured-console.test-helper';

type ListInput = { readonly cursor?: string };

const pages = vi.hoisted(() => ({
  list: (_input: ListInput): Promise<unknown> => Promise.reject(new Error('unset')),
}));

vi.mock('@/lib/public-api-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/public-api-client')>()),
  connectPublicApi: async () => ({ workspaces: { list: (input: ListInput) => pages.list(input) } }),
}));

const FULL: WorkspaceAccess = { state: 'full', readOnlyAt: null };
const READ_ONLY: WorkspaceAccess = {
  state: 'read_only',
  readOnlyAt: '2027-01-31T12:00:00.000Z',
};

const entry = (workspaceId: string, access: WorkspaceAccess) => ({
  id: workspaceId,
  trial:
    access.readOnlyAt === null
      ? null
      : { status: 'active', planId: PLAN_IDS.teamsPro, endsAt: access.readOnlyAt },
  billing: null,
  capabilities: workspaceCapabilities(
    workspaceCapabilityInputs({
      workspaceReadOnly: access.state === 'read_only',
      permissions: {
        membership: 'applied',
        granted: new Set(['can_manage_billing', 'can_create_brains']),
      },
    }),
  ).capabilities,
});

function serve(
  listed: (cursor: string | undefined) => {
    items: ReturnType<typeof entry>[];
    nextCursor: string | null;
  },
) {
  pages.list = async ({ cursor }) => listed(cursor);
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: () => {},
    }),
  );
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  resetPageAccountForTests();
  vi.useRealTimers();
});

async function renderAccessWithFakeTimers() {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  const { result } = renderHook(() => useWorkspaceAccess('acme'));
  await act(() => vi.advanceTimersByTimeAsync(0));
  return result;
}

describe('useWorkspaceAccess', () => {
  it('takes the workspace from the list the page read moments ago, and reads it again on return', async () => {
    let reads = 0;
    pages.list = async () => {
      reads += 1;
      return { items: [entry('acme', FULL)], nextCursor: null };
    };
    bindPageAccount('account-ada');
    queryClient.setQueryData(settingsKeys('account-ada').workspaces(), {
      items: [entry('acme', READ_ONLY)],
      nextCursor: null,
    });

    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access).toEqual(READ_ONLY));
    expect(reads).toBe(0);

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(result.current?.access).toEqual(FULL));
    expect(reads).toBe(1);
  });

  it('reads the list itself when the list the page holds has been marked stale', async () => {
    let reads = 0;
    pages.list = async () => {
      reads += 1;
      return { items: [entry('acme', FULL)], nextCursor: null };
    };
    bindPageAccount('account-ada');
    const listKey = settingsKeys('account-ada').workspaces();
    queryClient.setQueryData(listKey, { items: [entry('acme', READ_ONLY)], nextCursor: null });
    await queryClient.invalidateQueries({ queryKey: listKey });

    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access).toEqual(FULL));
    expect(reads).toBe(1);
  });

  it('reads the list itself when the page holds no list of its account', async () => {
    let reads = 0;
    pages.list = async () => {
      reads += 1;
      return { items: [entry('acme', READ_ONLY)], nextCursor: null };
    };
    bindPageAccount('account-ada');
    queryClient.setQueryData(settingsKeys('account-grace').workspaces(), {
      items: [entry('acme', FULL)],
      nextCursor: null,
    });

    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access).toEqual(READ_ONLY));
    expect(reads).toBe(1);
  });

  it('finds the workspace on a later page of the workspace list', async () => {
    serve((cursor) =>
      cursor === undefined
        ? { items: [entry('other', FULL)], nextCursor: 'page-2' }
        : { items: [entry('acme', READ_ONLY)], nextCursor: null },
    );

    const { result } = renderHook(() => useWorkspaceAccess('acme'));

    await waitFor(() => expect(result.current?.access).toEqual(READ_ONLY));
  });

  it('reads the workspace again when the tab regains focus, so paying clears the read-only notice', async () => {
    let access = READ_ONLY;
    serve(() => ({ items: [entry('acme', access)], nextCursor: null }));
    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access).toEqual(READ_ONLY));

    access = FULL;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });

    await waitFor(() => expect(result.current?.access).toEqual(FULL));
  });

  it('reads the workspace again once its read-only date passes', async () => {
    const readTimes: number[] = [];
    let readOnlyAt: string | undefined;
    pages.list = async () => {
      readTimes.push(Date.now());
      readOnlyAt ??= new Date(Date.now() + 100).toISOString();
      const access: WorkspaceAccess =
        readTimes.length === 1 ? { state: 'full', readOnlyAt } : { ...READ_ONLY, readOnlyAt };
      return { items: [entry('acme', access)], nextCursor: null };
    };
    const result = await renderAccessWithFakeTimers();
    expect(result.current?.access.state).toBe('full');

    await act(() => vi.advanceTimersByTimeAsync(1_100));

    expect(result.current?.access.state).toBe('read_only');
    expect(readTimes).toHaveLength(2);
    expect(readTimes[1]).toBeGreaterThanOrEqual(Date.parse(readOnlyAt ?? ''));
  });

  it.each([
    {
      case: 'a trial that was left',
      trial: { status: 'ended_early' },
      billing: null,
    },
    {
      case: 'a trial a subscription covers',
      trial: { status: 'active' },
      billing: { status: 'trialing', cancelAt: null },
    },
    { case: 'no trial', trial: null, billing: null },
  ] as const)('does not read the workspace again at the trial end for $case', async (listed) => {
    let reads = 0;
    let endsAt: string | undefined;
    pages.list = async () => {
      reads += 1;
      endsAt ??= new Date(Date.now() + 100).toISOString();
      return {
        items: [
          {
            ...entry('acme', FULL),
            trial:
              listed.trial === null ? null : { ...listed.trial, planId: PLAN_IDS.teamsPro, endsAt },
            billing: listed.billing,
          },
        ],
        nextCursor: null,
      };
    };
    const result = await renderAccessWithFakeTimers();
    expect(result.current?.access).toEqual(FULL);

    await act(() => vi.advanceTimersByTimeAsync(2_000));

    expect(reads).toBe(1);
  });

  it('reads the workspace itself when the list the page holds says its read-only date has already passed', async () => {
    let reads = 0;
    const passed = new Date(Date.now() - 60_000).toISOString();
    pages.list = async () => {
      reads += 1;
      return { items: [entry('acme', { ...READ_ONLY, readOnlyAt: passed })], nextCursor: null };
    };
    bindPageAccount('account-ada');
    queryClient.setQueryData(settingsKeys('account-ada').workspaces(), {
      items: [entry('acme', { state: 'full', readOnlyAt: passed })],
      nextCursor: null,
    });

    const { result } = renderHook(() => useWorkspaceAccess('acme'));

    await waitFor(() => expect(result.current?.access.state).toBe('read_only'));
    expect(reads).toBe(1);
  });

  it('keeps the last reading when a later read fails, and logs why', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    let calls = 0;
    const second = Promise.withResolvers<never>();
    pages.list = () => {
      calls += 1;
      if (calls === 1)
        return Promise.resolve({ items: [entry('acme', READ_ONLY)], nextCursor: null });
      return second.promise;
    };
    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access).toEqual(READ_ONLY));

    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(calls).toBe(2));
    await act(async () => {
      second.reject(new Error('offline'));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(result.current?.access).toEqual(READ_ONLY);
    expect(structuredConsoleLines(warn)).toContainEqual(
      expect.objectContaining({
        event: 'workspace-access-read-failed',
        read: 'workspaces',
        error: expect.objectContaining({ name: 'Error', message: 'offline' }),
      }),
    );
  });

  it('waits for the next return to the tab when the read-only date is further away than a timer can wait', async () => {
    const readOnlyAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
    const causes: string[] = [];
    let focused = false;
    pages.list = async () => {
      causes.push(focused ? 'after focus' : 'before focus');
      return {
        items: [entry('acme', { state: 'full', readOnlyAt })],
        nextCursor: null,
      };
    };
    const { result } = renderHook(() => useWorkspaceAccess('acme'));
    await waitFor(() => expect(result.current?.access.readOnlyAt).toBe(readOnlyAt));

    focused = true;
    act(() => {
      window.dispatchEvent(new Event('focus'));
    });
    await waitFor(() => expect(causes.length).toBeGreaterThanOrEqual(2));

    expect(causes.slice(0, 2)).toEqual(['before focus', 'after focus']);
  });

  it('does not keep re-reading when this device says the read-only date has passed but the server still gives full access', async () => {
    let calls = 0;
    const readOnlyAt = new Date(Date.now() - 60_000).toISOString();
    pages.list = async () => {
      calls += 1;
      return {
        items: [entry('acme', { state: 'full', readOnlyAt })],
        nextCursor: null,
      };
    };
    const result = await renderAccessWithFakeTimers();
    expect(result.current?.access.readOnlyAt).toBe(readOnlyAt);

    await act(() => vi.advanceTimersByTimeAsync(2_500));

    expect(calls).toBe(1);
  });
});

describe('rereadDelay', () => {
  const readOnlyAt = Date.parse('2027-01-01T12:00:00.000Z');
  const shown: WorkspaceAccess = { state: 'full', readOnlyAt: '2027-01-01T12:00:00.000Z' };
  const readBefore = readOnlyAt - 60_000;
  const settled = (dataUpdatedAt: number, errorUpdatedAt = 0) => ({
    fetchStatus: 'idle' as const,
    dataUpdatedAt,
    errorUpdatedAt,
  });

  it('keeps the re-read due after the read-only time until a later read lands', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readOnlyAt + 500);

    const delay = rereadDelay(shown, settled(readBefore));

    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(500);
  });

  it('is not due while a list read is in flight or paused, and is due again once it settles', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readOnlyAt + 5000);

    expect(rereadDelay(shown, { ...settled(readBefore), fetchStatus: 'fetching' })).toBeUndefined();
    expect(rereadDelay(shown, { ...settled(readBefore), fetchStatus: 'paused' })).toBeUndefined();
    expect(rereadDelay(shown, settled(readBefore))).toBeGreaterThan(0);
  });

  it('keeps the timed re-read after a read that landed too soon after the read-only time to reflect it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readOnlyAt + 300);

    const delay = rereadDelay(shown, settled(readOnlyAt + 203));

    expect(delay).toBeGreaterThan(0);
    expect(delay).toBeLessThanOrEqual(700);
  });

  it('stops once a read lands at or after the timed re-read, whether it succeeded or failed', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readOnlyAt + 1500);

    expect(rereadDelay(shown, settled(readOnlyAt + 1000))).toBeUndefined();
    expect(rereadDelay(shown, settled(readBefore, readOnlyAt + 1000))).toBeUndefined();
  });

  it('is not due when the read-only time is further away than a browser timer can wait', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(readOnlyAt - 30 * 86_400_000);

    expect(rereadDelay(shown, settled(readOnlyAt - 30 * 86_400_000))).toBeUndefined();
  });

  it('is not due for an answer with no read-only time or one already read-only', () => {
    expect(rereadDelay(FULL, settled(0))).toBeUndefined();
    expect(rereadDelay(READ_ONLY, settled(0))).toBeUndefined();
  });
});
