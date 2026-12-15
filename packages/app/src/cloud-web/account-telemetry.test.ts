import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { QueryClient, queryOptions } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as actualAccountSignOut from '@/lib/account-sign-out';
import * as actualBrainSession from '@/lib/brain-session-ended';
import * as actualQueryClient from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import * as actualTelemetry from '@/telemetry';
import * as actualPostHog from './posthog';

type SignedIn = {
  readonly status: 'signed-in';
  readonly account: { readonly server: string; readonly accountId: string };
};
type SignedOut = { readonly status: 'signed-out' };
type WaitUntilSettled = (withinMs: number) => Promise<void>;
type SignOutListener = (waitUntilSettled: WaitUntilSettled) => void;

const accountRequest = vi.fn<() => Promise<SignedIn | SignedOut>>();
const setPostHogAccount = vi.fn<(accountId: string | null) => Promise<void>>();
const setFrontendTelemetrySignedIn = vi.fn<(signedIn: boolean) => void>();
const setPostHogCapturePaused = vi.fn<(paused: boolean) => void>();
const setSentrySignedIn = vi.fn<(signedIn: boolean) => void>();
const LOCAL_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const CLOUD_BRAIN_ID = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
const sessionListeners = new Set<() => void>();
const signOutListeners = new Set<SignOutListener>();
let queryClient: QueryClient;
let sessionAllowed: boolean;
let configured: boolean;
let tracesConfigured: boolean;
let sentryConfigured: boolean;
let stopWatching: (() => void) | undefined;

function signedIn(accountId: string): SignedIn {
  return { status: 'signed-in', account: { server: 'https://cloud.example', accountId } };
}

function accountQueryOptions() {
  return queryOptions({
    queryKey: SIGNED_IN_SESSION_KEY,
    queryFn: accountRequest,
    staleTime: 0,
  });
}

function updateSession(allowed: boolean): void {
  sessionAllowed = allowed;
  for (const listener of sessionListeners) listener();
}

function beginSignOut() {
  const settled = Promise.withResolvers<void>();
  for (const listener of signOutListeners) listener(() => settled.promise);
  return async () => {
    settled.resolve();
    await settled.promise;
  };
}

async function navigate(pathname: string): Promise<void> {
  window.location.pathname = pathname;
  const { brainScopeFromPath, switchBrainScope } = await import('@/lib/brain-scope');
  switchBrainScope(brainScopeFromPath(pathname));
}

async function showLocalBrain(): Promise<void> {
  const { enterBrain } = await import('@/lib/brain-scope');
  window.location.pathname = `/this-device/${LOCAL_BRAIN_ID}/`;
  enterBrain({
    brain: {
      host: 'device',
      brainId: parseDeviceBrainId(LOCAL_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    server: 'http://127.0.0.1:4100',
  });
}

async function showLoneFile(): Promise<void> {
  const { enterLoneFile } = await import('@/lib/brain-scope');
  window.location.pathname = '/lone_file';
  enterLoneFile(
    {
      origin: 'http://127.0.0.1:4200',
      documentName: 'todo',
      fileName: 'todo.md',
      path: '/notes/todo.md',
    },
    await loneFileDigest('/notes/todo.md'),
  );
}

async function showCloudBrain(): Promise<void> {
  const { enterBrain } = await import('@/lib/brain-scope');
  window.location.pathname = `/cloud_brain/${CLOUD_BRAIN_ID}/`;
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-1',
      },
      workspaceId: 'workspace',
      brainId: parseCloudBrainId(CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
    },
    name: 'Cloud brain',
  });
}

async function startWatching(): Promise<void> {
  const { watchAccountTelemetry } = await import('./account-telemetry');
  stopWatching = watchAccountTelemetry();
}

beforeEach(() => {
  vi.resetModules();
  accountRequest.mockReset();
  setPostHogAccount.mockReset().mockResolvedValue(undefined);
  setFrontendTelemetrySignedIn.mockReset();
  setPostHogCapturePaused.mockReset();
  setSentrySignedIn.mockReset();
  vi.stubGlobal('window', { location: { pathname: '/' } });
  sessionListeners.clear();
  signOutListeners.clear();
  sessionAllowed = true;
  configured = true;
  tracesConfigured = true;
  sentryConfigured = true;
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Number.POSITIVE_INFINITY } },
  });
  vi.doMock('@/lib/data/query-client', () => ({ ...actualQueryClient, queryClient }));
  vi.doMock('./posthog', () => ({
    ...actualPostHog,
    posthogConfigured: configured,
    setPostHogAccount,
    setPostHogCapturePaused,
  }));
  vi.doMock('@/telemetry', () => ({
    ...actualTelemetry,
    frontendTelemetryConfigured: tracesConfigured,
    setFrontendTelemetrySignedIn,
  }));
  vi.doMock('@/sentry', async () => {
    const actualSentry = await vi.importActual<typeof import('@/sentry')>('@/sentry');
    return { ...actualSentry, sentryConfigured, setSentrySignedIn };
  });
  vi.doMock('@/lib/brain-session-ended', () => ({
    ...actualBrainSession,
    brainSessionCollaborationAllowed: () => sessionAllowed,
    subscribeBrainSession: (listener: () => void) => {
      sessionListeners.add(listener);
      return () => sessionListeners.delete(listener);
    },
    waitUntilAccountSignOutSettles: (waitUntilSettled: WaitUntilSettled) =>
      waitUntilSettled(20_000),
  }));
  vi.doMock('@/lib/account-sign-out', () => ({
    ...actualAccountSignOut,
    subscribeAccountSignOut: (listener: SignOutListener) => {
      signOutListeners.add(listener);
      return () => signOutListeners.delete(listener);
    },
  }));
});

afterEach(() => {
  stopWatching?.();
  stopWatching = undefined;
  queryClient.clear();
  vi.doUnmock('@/lib/data/query-client');
  vi.doUnmock('./posthog');
  vi.doUnmock('@/telemetry');
  vi.doUnmock('@/lib/brain-session-ended');
  vi.doUnmock('@/lib/account-sign-out');
  vi.unstubAllGlobals();
});

test('subscribes without starting an account request', async () => {
  await startWatching();
  expect(accountRequest).not.toHaveBeenCalled();
  expect(queryClient.getQueryCache().getAll()).toEqual([]);
  expect(setPostHogAccount).not.toHaveBeenCalled();
});

test('starts capture for an already verified cached account', async () => {
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  expect(accountRequest).toHaveBeenCalledTimes(1);
  expect(setPostHogAccount).toHaveBeenCalledExactlyOnceWith('account-1');
  expect(setFrontendTelemetrySignedIn).toHaveBeenCalledExactlyOnceWith(true);
});

test('leaves an existing account request intact and ignores its result after signout', async () => {
  const response = Promise.withResolvers<SignedIn>();
  accountRequest.mockReturnValue(response.promise);
  const request = queryClient.query(accountQueryOptions());
  await startWatching();
  const settleSignOut = beginSignOut();
  response.resolve(signedIn('account-1'));
  await expect(request).resolves.toEqual(signedIn('account-1'));
  expect(queryClient.getQueryState(accountQueryOptions().queryKey)?.status).toBe('success');
  expect(accountRequest).toHaveBeenCalledTimes(1);
  expect(setPostHogAccount.mock.calls).toEqual([[null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[false]]);
  await settleSignOut();
});

test('ignores a request started during signout even when it completes after settlement', async () => {
  await startWatching();
  const settleSignOut = beginSignOut();
  const response = Promise.withResolvers<SignedIn>();
  accountRequest.mockReturnValueOnce(response.promise);
  const request = queryClient.query(accountQueryOptions());
  await settleSignOut();
  response.resolve(signedIn('account-1'));
  await request;
  expect(setPostHogAccount.mock.calls).toEqual([[null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[false]]);
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount).toHaveBeenLastCalledWith('account-1');
  expect(accountRequest).toHaveBeenCalledTimes(2);
});

test('requires fresh verification after an unknown recheck restores the project session', async () => {
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  updateSession(false);
  const settleSignOut = beginSignOut();
  await settleSignOut();
  updateSession(true);
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null], [null]]);
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount).toHaveBeenLastCalledWith('account-1');
});

test('stops capture when the account session ends', async () => {
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await startWatching();
  await queryClient.query(accountQueryOptions());
  updateSession(false);
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[true], [false]]);
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[true], [false]]);
});

test('stops capture when verification fails and resumes after a successful request', async () => {
  await startWatching();
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  const failure = new Error('Account verification failed');
  accountRequest.mockRejectedValueOnce(failure);
  await expect(queryClient.query(accountQueryOptions())).rejects.toBe(failure);
  expect(setPostHogAccount).toHaveBeenLastCalledWith(null);
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount).toHaveBeenLastCalledWith('account-1');
});

test('stops capture when a sign-out resets the session read', async () => {
  await startWatching();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  for (const query of queryClient
    .getQueryCache()
    .findAll({ queryKey: accountQueryOptions().queryKey, exact: true }))
    query.reset();
  expect(setPostHogAccount).toHaveBeenLastCalledWith(null);
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(false);
});

test('stops capture when the session read answers signed out while collaboration stays allowed', async () => {
  await startWatching();
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  accountRequest.mockImplementationOnce(async () => {
    updateSession(true);
    return { status: 'signed-out' };
  });
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[true], [false]]);
});

test('stops capture when the account query is removed', async () => {
  await startWatching();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  queryClient.removeQueries({ queryKey: accountQueryOptions().queryKey, exact: true });
  expect(setPostHogAccount).toHaveBeenLastCalledWith(null);
});

test('does not treat manual cache updates or unrelated queries as verification', async () => {
  await startWatching();
  queryClient.setQueryData(accountQueryOptions().queryKey, signedIn('account-1'));
  await queryClient.query({
    queryKey: ['another-account-query'],
    queryFn: async () => signedIn('account-2'),
  });
  expect(setPostHogAccount).not.toHaveBeenCalled();
});

test('does not subscribe when every telemetry integration is unconfigured', async () => {
  configured = false;
  tracesConfigured = false;
  sentryConfigured = false;
  const subscribeQuery = vi.spyOn(queryClient.getQueryCache(), 'subscribe');
  await startWatching();
  expect(sessionListeners.size).toBe(0);
  expect(signOutListeners.size).toBe(0);
  expect(subscribeQuery).not.toHaveBeenCalled();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  expect(setPostHogAccount).not.toHaveBeenCalled();
});

test('leaves capture off and removes all listeners when watching stops', async () => {
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  stopWatching?.();
  expect(sessionListeners.size).toBe(0);
  expect(signOutListeners.size).toBe(0);
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
  expect(setFrontendTelemetrySignedIn.mock.calls).toEqual([[true], [false]]);
  expect(setSentrySignedIn.mock.calls).toEqual([[true], [false]]);
  await queryClient.query(accountQueryOptions());
  updateSession(false);
  await beginSignOut()();
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
});

test('enables tracing without requiring PostHog configuration', async () => {
  configured = false;
  await startWatching();
  expect(accountRequest).not.toHaveBeenCalled();
  expect(setFrontendTelemetrySignedIn).not.toHaveBeenCalled();
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  expect(setFrontendTelemetrySignedIn).toHaveBeenCalledExactlyOnceWith(true);
  updateSession(false);
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(false);
});

test('enables Sentry without PostHog or tracing configured', async () => {
  configured = false;
  tracesConfigured = false;
  await startWatching();
  expect(setSentrySignedIn).not.toHaveBeenCalled();
  accountRequest.mockResolvedValueOnce(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  expect(setSentrySignedIn).toHaveBeenCalledExactlyOnceWith(true);
  updateSession(false);
  expect(setSentrySignedIn).toHaveBeenLastCalledWith(false);
});

test('captures a signed-in account while a cloud brain is shown', async () => {
  await showCloudBrain();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  expect(setPostHogAccount).toHaveBeenCalledExactlyOnceWith('account-1');
  expect(setFrontendTelemetrySignedIn).toHaveBeenCalledExactlyOnceWith(true);
});

test.each([
  ['a local brain', showLocalBrain],
  ['a lone file', showLoneFile],
])('sends nothing for a signed-in account while %s is shown', async (_shown, show) => {
  await show();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  await queryClient.refetchQueries({ queryKey: accountQueryOptions().queryKey });
  expect(accountRequest).toHaveBeenCalledTimes(2);
  expect(setPostHogAccount).not.toHaveBeenCalledWith('account-1');
  expect(setFrontendTelemetrySignedIn).not.toHaveBeenCalledWith(true);
});

test('pauses this window without resetting the account when a local brain replaces the cloud brain', async () => {
  await showCloudBrain();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  await showLocalBrain();
  expect(setPostHogAccount.mock.calls).toEqual([['account-1']]);
  expect(setPostHogCapturePaused).toHaveBeenLastCalledWith(true);
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(false);
  await showCloudBrain();
  expect(setPostHogCapturePaused).toHaveBeenLastCalledWith(false);
  expect(setPostHogAccount).toHaveBeenLastCalledWith('account-1');
  expect(setPostHogAccount.mock.invocationCallOrder.at(-1)).toBeLessThan(
    setPostHogCapturePaused.mock.invocationCallOrder.at(-1) ?? 0,
  );
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(true);
});

test('sends nothing on a cold start into a local brain that has not opened yet', async () => {
  window.location.pathname = `/this-device/${LOCAL_BRAIN_ID}/`;
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  await queryClient.refetchQueries({ queryKey: accountQueryOptions().queryKey });
  expect(accountRequest).toHaveBeenCalledTimes(2);
  expect(setPostHogAccount).not.toHaveBeenCalled();
  expect(setFrontendTelemetrySignedIn).not.toHaveBeenCalledWith(true);
});

test('stays paused while a local brain the window moved to has not opened', async () => {
  await showCloudBrain();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  await navigate(`/this-device/${LOCAL_BRAIN_ID}/`);
  await queryClient.refetchQueries({ queryKey: accountQueryOptions().queryKey });
  await navigate(`/this-device/${LOCAL_BRAIN_ID}/`);
  expect(setPostHogAccount.mock.calls).toEqual([['account-1']]);
  expect(setPostHogCapturePaused).toHaveBeenLastCalledWith(true);
  expect(setFrontendTelemetrySignedIn.mock.calls.slice(1)).not.toContainEqual([true]);
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(false);
});

test('does not resume on a brain change while the session awaits fresh verification', async () => {
  await showCloudBrain();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  await beginSignOut()();
  const response = Promise.withResolvers<SignedIn>();
  accountRequest.mockReturnValueOnce(response.promise);
  const recheck = queryClient.refetchQueries({ queryKey: accountQueryOptions().queryKey });
  await showCloudBrain();
  expect(setPostHogAccount.mock.calls).toEqual([['account-1'], [null]]);
  expect(setFrontendTelemetrySignedIn).toHaveBeenLastCalledWith(false);
  response.resolve(signedIn('account-1'));
  await recheck;
  expect(setPostHogAccount).toHaveBeenLastCalledWith('account-1');
});

test('stays paused on a page outside the brain while the local brain is still shown', async () => {
  await showLocalBrain();
  accountRequest.mockResolvedValue(signedIn('account-1'));
  await queryClient.query(accountQueryOptions());
  await startWatching();
  window.location.pathname = '/~/account';
  await queryClient.refetchQueries({ queryKey: accountQueryOptions().queryKey });
  expect(accountRequest).toHaveBeenCalledTimes(2);
  expect(setPostHogAccount).not.toHaveBeenCalled();
  expect(setFrontendTelemetrySignedIn).not.toHaveBeenCalledWith(true);
});
