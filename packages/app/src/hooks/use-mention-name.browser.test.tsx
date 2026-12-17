import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
  lookupWorkspaceMember,
} from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { i18n } from '@/lib/i18n';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { useMentionName, useMentionNames } from './use-mention-name';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const WORKSPACE = 'wsp_9z8y';
const BRAIN = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const jane = 'usr_janedoe00001';
const janeAsRead = { userId: jane, displayName: 'Jane Doe', removed: true };
const alex = 'usr_7km2xp9qa4ls';

function alexListed(): Response {
  return Response.json({
    candidates: [{ userId: alex, displayName: 'Alex', email: null, mentionToken: `<@${alex}>` }],
    people: [{ userId: alex, displayName: 'Alex', removed: false }],
    peopleComplete: false,
  });
}

function stubLocalMemberReads(...answers: Promise<Response>[]) {
  setBrowserBrainId('mention-name-project');
  setCommentsAvailable(true);
  const pending = answers.values();
  const read = vi.fn((input: RequestInfo | URL) => {
    expect(localApiRoute(input)).toBe('comments/mention-candidates');
    const answer = pending.next();
    if (answer.done) throw new Error('the local mention list was read more often than planned');
    return answer.value;
  });
  vi.stubGlobal('fetch', read);
  return read;
}

function departedJane(): Response {
  return Response.json({
    user: { id: jane, name: 'Jane Doe', image: null, email: 'jane@example.com' },
    role: 'member',
    status: 'removed',
    removedAt: '2026-11-01T00:00:00.000Z',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    capabilities: {
      changeRole: { allowed: false, reasons: ['member_removed'], assignableRoles: [] },
      remove: { allowed: false, reasons: ['member_removed'] },
    },
  });
}

function showCloudBrainAnswering(answers: readonly (() => Promise<Response>)[]): string[] {
  const meta = markPageAsCloudWeb();
  onTestFinished(() => {
    meta.remove();
    switchBrainScope({ brainPath: null });
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(window.location.origin)), accountId: 'ada' },
      workspaceId: WORKSPACE,
      brainId: BRAIN,
    },
    name: 'Cloud notes',
  });
  setBrowserBrainId(BRAIN);
  setCommentsAvailable(true);
  const memberReads: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input));
      if (pathname.endsWith('/members')) return Response.json(brainMemberPage([]));
      if (pathname === `/v1/workspaces/${WORKSPACE}/members/${jane}`) {
        const answer = answers[memberReads.length];
        memberReads.push(pathname);
        if (answer === undefined)
          throw new Error('the workspace member was read more often than planned');
        return answer();
      }
      throw new Error(`unexpected request to ${pathname}`);
    }),
  );
  return memberReads;
}

function freezeClock(): number {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  return Date.now();
}

const withI18n = ({ children }: { readonly children: ReactNode }) => (
  <I18nProvider i18n={i18n}>{children}</I18nProvider>
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
});

test('shows the loading placeholder while the member list is first read', async () => {
  const first = Promise.withResolvers<Response>();
  const read = stubLocalMemberReads(first.promise);
  const { result } = renderHook(() => useMentionName(true), { wrapper: withI18n });

  expect(result.current(alex)).toBe('…');
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  await act(async () => first.resolve(alexListed()));
  await waitFor(() => expect(result.current(alex)).toBe('Alex'));
});

test('never hands the loading placeholder to a caller that opts out of it', async () => {
  const first = Promise.withResolvers<Response>();
  const read = stubLocalMemberReads(first.promise);
  const { result } = renderHook(() => useMentionName(true, { showLoading: false }), {
    wrapper: withI18n,
  });

  expect(result.current(alex)).toBe('Unknown user');
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  await act(async () => first.resolve(alexListed()));
  await waitFor(() => expect(result.current(alex)).toBe('Alex'));
});

test('settles to Unknown when the project turns out to have no member list', () => {
  const read = stubLocalMemberReads();
  __resetCommentsAvailabilityForTests();
  const { result } = renderHook(() => useMentionName(true), { wrapper: withI18n });

  expect(result.current(alex)).toBe('…');
  act(() => setCommentsAvailable(false));
  expect(result.current(alex)).toBe('Unknown user');
  expect(read).not.toHaveBeenCalled();
});

test('a person missing from a loaded list stays Unknown while the list is read again', async () => {
  const first = Promise.withResolvers<Response>();
  const reread = Promise.withResolvers<Response>();
  const read = stubLocalMemberReads(first.promise, reread.promise);
  const { result } = renderHook(() => useMentionName(true), { wrapper: withI18n });

  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  await act(async () => first.resolve(alexListed()));
  await waitFor(() => expect(result.current(alex)).toBe('Alex'));

  act(() => void loadMentionPeople({ revalidate: true }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(result.current('usr_removed12345')).toBe('Unknown user');
  await act(async () => reread.resolve(alexListed()));
});

test('a former member keeps their name and Deactivated mark while their entry is read again after five minutes, and when that read fails', async () => {
  const start = freezeClock();
  let failRefresh = () => {};
  const memberReads = showCloudBrainAnswering([
    async () => departedJane(),
    () =>
      new Promise<Response>((resolve) => {
        failRefresh = () => resolve(publicApiError(503, 'SERVICE_UNAVAILABLE', 'Try again'));
      }),
  ]);
  const { result, rerender } = renderHook(
    () => {
      const nameOf = useMentionName(true);
      const { deactivated } = useMentionNames(true);
      return { name: nameOf(jane), deactivated: deactivated(jane) };
    },
    { wrapper: withI18n },
  );
  await waitFor(() => expect(result.current).toEqual({ name: 'Jane Doe', deactivated: true }));
  expect(memberReads).toHaveLength(1);

  vi.setSystemTime(start + 5 * 60_000);
  rerender();
  await waitFor(() => expect(memberReads).toHaveLength(2));
  await act(async () => {});
  expect(result.current).toEqual({ name: 'Jane Doe', deactivated: true });

  failRefresh();
  expect(await lookupWorkspaceMember(jane)).toEqual(janeAsRead);
  await act(async () => {});
  expect(result.current).toEqual({ name: 'Jane Doe', deactivated: true });
});

test('a refused workspace member read is not sent again until its Retry-After has passed', async () => {
  const start = freezeClock();
  const memberReads = showCloudBrainAnswering([
    async () =>
      Response.json(
        { code: 'TOO_MANY_REQUESTS', message: 'Slow down' },
        { status: 429, headers: { 'Retry-After': '60' } },
      ),
    async () => departedJane(),
  ]);

  expect(await lookupWorkspaceMember(jane)).toBeUndefined();
  expect(await lookupWorkspaceMember(jane)).toBeUndefined();
  vi.setSystemTime(start + 59_000);
  expect(await lookupWorkspaceMember(jane)).toBeUndefined();
  expect(memberReads).toHaveLength(1);

  vi.setSystemTime(start + 60_000);
  expect(await lookupWorkspaceMember(jane)).toEqual(janeAsRead);
  expect(memberReads).toHaveLength(2);
});
