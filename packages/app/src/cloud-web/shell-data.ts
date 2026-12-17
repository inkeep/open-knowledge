import { type CloudAccountRef, parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  createPublicApiClient,
  type PublicApiClient,
  paginate,
  readArrivals,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { createRouterUtils } from '@orpc/tanstack-query';
import {
  CancelledError,
  type DefaultError,
  hashKey,
  type NetworkMode,
  onlineManager,
  type QueryExecuteOptions,
  type QueryKey,
  queryOptions,
  skipToken,
  useQuery,
} from '@tanstack/react-query';
import { useEffect, useSyncExternalStore } from 'react';
import { getBrainScope } from '@/lib/brain-scope';
import {
  type AccountSessionAnswer,
  brainSessionSigningOut,
  hasAccountSessionEnded,
  noteAccountSessionEnded,
  reportPageAccountChanged,
  subscribeAccountSession,
  useAccountSessionEnded,
} from '@/lib/brain-session-ended';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { cloudConnection, subscribeCloudConnection } from '@/lib/cloud-connection';
import type { CloudClients, SessionAnswer } from '@/lib/data/clients/clients';
import { clients, configuredClients, installClients } from '@/lib/data/clients/installed-clients';
import {
  createWebClients,
  pageCloudServer,
  type SignedInProfile,
} from '@/lib/data/clients/web-clients';
import { accountQueryPrefix, queryClient } from '@/lib/data/query-client';
import { type SessionAnswerAtSignOut, SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { endAccountSession } from '@/lib/data/resource';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import type { BrainBytesSort } from '@/lib/data/settings-keys';
import {
  brainReadOptions,
  companyWorkspacesReadOptions,
  fileInvitationsForYouReadOptions,
  invitationsForYouReadOptions,
  largestBrainsReadOptions,
  lastOpenedReadyBrainReadOptions,
  planOffersReadOptions,
  workspaceBrainsReadOptions,
  workspaceListReadOptions,
  workspaceUsageReadOptions,
} from '@/lib/data/settings-reads';
import type { CloudBrainScope, SettingsWriteHost } from '@/lib/data/settings-write';
import { bindPageAccount, pageAccountId } from '@/lib/page-account';
import {
  answersAccountDeactivated,
  interceptPublicApiCalls,
  subscribeAccountDeactivatedAnswers,
} from '@/lib/public-api-client';
import { httpDateMs } from '@/lib/time';
import {
  type NotificationsSource,
  unreadCountOptions,
  unreadCountsOptions,
} from '@/notifications/notification-queries';
import { NEW_NOTIFICATIONS_POLL_MS, type ShellArrivalsRead } from './new-notifications';
import { shellBrains } from './shell-lists';
import { isLocalBrainPath } from './this-computer-paths';
import { settingUpPoll, settingUpPollInterval } from './workspace-home-state';

export type SignedInAccount = SignedInProfile;

export class AccountSessionSignedOut extends Error {
  override name = 'AccountSessionSignedOut';

  constructor() {
    super('Nobody is signed in to this page.');
  }
}

const ACCOUNT_RECHECK_TIMEOUT_MS = 15_000;

// precedent #project-scope-as-one-unit app-wide: set once this page's account is deleted and the page is leaving it, which no project switch undoes.
let leavingAccount = false;

export function holdShellForAccountExit(): void {
  leavingAccount = true;
  void queryClient.cancelQueries();
}

export function resetShellAccountExitForTests(): void {
  leavingAccount = false;
}

function endShellAccountSessionOnce(sessionAnswer: SessionAnswerAtSignOut): void {
  if (leavingAccount || hasAccountSessionEnded()) return;
  endAccountSession(sessionAnswer);
  noteAccountSessionEnded();
}

export function endShellAccountSession(): void {
  endShellAccountSessionOnce('take-away');
}

function pageAccount(accountId: string): CloudAccountRef {
  return { server: configuredClients().cloudServer, accountId };
}

function accountClients(accountId: string): CloudClients {
  return configuredClients().account(pageAccount(accountId));
}

export function accountApiOf(accountId: string): PublicApiClient {
  return accountClients(accountId).api;
}

export function workspaceBrainApiOf(accountId: string, workspace: string): PublicApiClient {
  const { transport } = accountClients(accountId);
  return createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'full',
    ...transport,
    projectWorkspace: workspace,
    fetch: (url, init) => transport.fetch(url, { ...init, cache: 'no-store' }),
  });
}

function signedInAccountIdOf(answer: SessionAnswer | undefined): string | null {
  return answer?.status === 'signed-in' ? answer.account.accountId : null;
}

export function watchShellAccountSignOut(): () => void {
  return clients().signals.subscribe((signal) => {
    if (signal !== 'account') return;
    if (leavingAccount || brainSessionSigningOut() || cloudBrainOpen()) return;
    void readAgain(queryClient, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' });
  });
}

function answersUnauthorized(error: unknown): boolean {
  const { source, code } = classifyPublicApiError(error);
  return source === 'api' && code === 'UNAUTHORIZED';
}

export async function recheckShellAccountSession(): Promise<AccountSessionAnswer> {
  try {
    const answer = await configuredClients().session.read(
      AbortSignal.timeout(ACCOUNT_RECHECK_TIMEOUT_MS),
    );
    if (answer.status === 'signed-out') return 'ended';
    const { accountId } = answer.account;
    if (!bindSignedInAccountId(accountId) || accountId !== pageAccountId()) return 'unknown';
    const profile = queryClient.getQueryData<SignedInAccount>(
      signedInAccountQueryOptions(accountId).queryKey,
    );
    return profile === undefined || profile.deactivatedAt === null ? 'alive' : 'deactivated';
  } catch {
    return 'unknown';
  }
}

class QueryPausedError extends Error {
  override name = 'QueryPausedError';
}

export function watchPausedOffline(queryKey: QueryKey, onPausedOffline: () => void): () => void {
  const queryCache = queryClient.getQueryCache();
  const queryHash = hashKey(queryKey);
  const stopWatchingCache = queryCache.subscribe(({ query }) => {
    if (query.queryHash === queryHash) settleIfPausedOffline();
  });
  const stopWatchingOnline = onlineManager.subscribe(settleIfPausedOffline);
  function stopWatching(): void {
    stopWatchingCache();
    stopWatchingOnline();
  }
  function settleIfPausedOffline(): void {
    if (onlineManager.isOnline()) return;
    if (queryCache.get(queryHash)?.state.fetchStatus !== 'paused') return;
    stopWatching();
    onPausedOffline();
  }
  settleIfPausedOffline();
  return stopWatching;
}

export function readShellQuery<
  TQueryFnData,
  TError = DefaultError,
  TData = TQueryFnData,
  TQueryData = TQueryFnData,
  TQueryKey extends QueryKey = QueryKey,
  TPageParam = never,
>(
  options: QueryExecuteOptions<TQueryFnData, TError, TData, TQueryData, TQueryKey, TPageParam>,
): Promise<TData> {
  const queryCache = queryClient.getQueryCache();
  const queryHash = hashKey(options.queryKey);
  function readingAgain(): boolean {
    const fetchStatus = queryCache.get(queryHash)?.state.fetchStatus;
    return fetchStatus !== undefined && fetchStatus !== 'idle';
  }
  function joinRead(): Promise<TData> {
    const joining = readingAgain();
    let joinedFetchCancelled = false;
    const stopWatchingCancel = queryCache.subscribe((event) => {
      if (event.query.queryHash !== queryHash) return;
      if (
        event.type === 'removed' ||
        (event.type === 'updated' && event.action.type === 'setState')
      )
        joinedFetchCancelled = joining;
    });
    return queryClient.query(options).then(
      (value) => {
        stopWatchingCancel();
        if (!joinedFetchCancelled) return value;
        if (readingAgain()) return joinRead();
        throw new CancelledError({ revert: true });
      },
      (error: unknown) => {
        stopWatchingCancel();
        if (!(error instanceof CancelledError && error.silent && readingAgain())) throw error;
        return joinRead();
      },
    );
  }
  const read = joinRead();
  return new Promise<TData>((resolve, reject) => {
    const stopWatching = watchPausedOffline(options.queryKey, () =>
      reject(new QueryPausedError('The read is waiting for a connection.')),
    );
    read.then(
      (value) => {
        stopWatching();
        resolve(value);
      },
      (error: unknown) => {
        stopWatching();
        reject(error);
      },
    );
  });
}

function rereadDeactivatedAccount(): void {
  const accountId = pageAccountId();
  if (leavingAccount || accountId === null) return;
  const { queryKey } = signedInAccountQueryOptions(accountId);
  const profile = queryClient.getQueryData(queryKey);
  if (profile !== undefined && profile.deactivatedAt !== null) return;
  void queryClient.invalidateQueries({ queryKey });
}

subscribeAccountDeactivatedAnswers(rereadDeactivatedAccount);

function cloudBrainOpen(): boolean {
  const { brainPath } = getBrainScope();
  return brainPath !== null && !isLocalBrainPath(brainPath);
}

function endsAccountSessionOn(
  unauthorized: boolean,
  sessionAnswer: SessionAnswerAtSignOut,
): boolean {
  if (!unauthorized || cloudBrainOpen()) return false;
  endShellAccountSessionOnce(sessionAnswer);
  return true;
}

export function handleShellAccountAnswer(response: Response): boolean {
  return (
    endsAccountSessionOn(response.status === 401, 'take-away') ||
    answersAccountDeactivated(response)
  );
}

async function watchingAccountSession<T>({ next }: { next: () => Promise<T> }): Promise<T> {
  try {
    return await next();
  } catch (error) {
    endsAccountSessionOn(answersUnauthorized(error), 'take-away');
    throw error;
  }
}

// precedent #project-scope-as-one-unit app-wide: one watched client per account, kept for the page's life.
const watchedAccountApis = new WeakMap<PublicApiClient, PublicApiClient>();

function watched(api: PublicApiClient): PublicApiClient {
  const known = watchedAccountApis.get(api);
  if (known !== undefined) return known;
  const made = interceptPublicApiCalls(api, watchingAccountSession);
  watchedAccountApis.set(api, made);
  return made;
}

export function brainSearchQueryKey(
  accountId: string,
  input: Parameters<PublicApiClient['brains']['search']>[0],
): readonly unknown[] {
  return accountUtils(accountId).brains.search.queryKey({ input });
}

export function brainFilterQueryKeys(accountId: string) {
  const { brains } = accountUtils(accountId);
  return {
    tags: (brainId: string) => brains.tags.list.queryKey({ input: { brainId } }),
    tagPages: (brainId: string, name: string) =>
      brains.tags.documents.list.queryKey({ input: { brainId, name } }),
    people: (brainId: string) => brains.members.list.queryKey({ input: { brainId } }),
  };
}

export function brainSearchRequest(accountId: string): {
  readonly api: PublicApiClient;
  readonly retryAfterMs: () => number | undefined;
} {
  let retryAfter: number | undefined;
  const { transport } = accountClients(accountId);
  const api = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'full',
    ...transport,
    fetch: async (url, init) => {
      const response = await transport.fetch(url, init);
      retryAfter = retryAfterMs(response.headers.get('Retry-After'), Date.now());
      return response;
    },
  });
  return { api: watched(api), retryAfterMs: () => retryAfter };
}

export function shellAccountApi(accountId: string): PublicApiClient {
  return watched(accountApiOf(accountId));
}

function accountUtils(accountId: string) {
  return createRouterUtils(accountApiOf(accountId), {
    prefix: accountQueryPrefix(accountId),
    queryInterceptors: [watchingAccountSession],
    infiniteInterceptors: [watchingAccountSession],
    mutationInterceptors: [watchingAccountSession],
  });
}

function cloudBrainClients(scope: CloudBrainScope): CloudClients {
  const brainId = parseCloudBrainId(scope.brainId);
  if (brainId === undefined) throw new Error(`Not a Cloud brain id: ${scope.brainId}`);
  return configuredClients().cloudBrain({
    host: 'cloud',
    account: pageAccount(scope.accountId),
    workspaceId: scope.workspaceId,
    brainId,
  });
}

// precedent #project-scope-as-one-unit app-wide: one settings write host per account, kept for the page's life.
const settingsWriteHosts = new WeakMap<CloudClients, SettingsWriteHost>();

export function shellSettingsWriteHost(accountId: string): SettingsWriteHost {
  const account = accountClients(accountId);
  const known = settingsWriteHosts.get(account);
  if (known !== undefined) return known;
  const made: SettingsWriteHost = {
    accountApi: watched(account.api),
    brainApi: (scope) => cloudBrainClients(scope).api,
    closingPage: {
      accountApi: watched(account.closingPage),
      brainApi: (scope) => cloudBrainClients(scope).closingPage,
    },
  };
  settingsWriteHosts.set(account, made);
  return made;
}

function bindSignedInAccountId(accountId: string): boolean {
  if (bindPageAccount(accountId)) return true;
  reportPageAccountChanged('signed-in-account');
  return false;
}

function settleSessionAnswer(answer: SessionAnswer): SessionAnswer {
  if (answer.status === 'signed-in') {
    bindSignedInAccountId(answer.account.accountId);
    return answer;
  }
  if (!endsAccountSessionOn(true, 'keep')) throw new AccountSessionSignedOut();
  return answer;
}

export const skippedAccountQuery = {
  queryKey: queryOptions<never>({ queryKey: ['no-account'], queryFn: skipToken }).queryKey,
  queryFn: skipToken,
} as const;

export function signedInSessionQueryOptions() {
  return queryOptions({
    queryKey: SIGNED_IN_SESSION_KEY,
    queryFn:
      clients().kind === 'device'
        ? skipToken
        : async ({ signal }) => settleSessionAnswer(await configuredClients().session.read(signal)),
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnWindowFocus: false,
  });
}

export function signedInAccountQueryOptions(accountId: string) {
  return accountUtils(accountId).me.get.queryOptions({
    networkMode: 'offlineFirst',
    retry: retryTransientOnceWhileOnline,
  });
}

export function showSignedInProfile(account: CloudAccountRef, profile: SignedInAccount): void {
  queryClient.setQueryData(signedInAccountQueryOptions(account.accountId).queryKey, profile);
}

export function installShellClients(): void {
  installClients(
    createWebClients({
      cloudServer: pageCloudServer(),
      onSignedIn: showSignedInProfile,
    }),
  );
}

export function showSignedInAccount(account: SignedInAccount): void {
  bindSignedInAccountId(account.id);
  const ref = pageAccount(account.id);
  const signedIn: SessionAnswer = { status: 'signed-in', account: ref };
  queryClient.setQueryData(SIGNED_IN_SESSION_KEY, signedIn);
  showSignedInProfile(ref, account);
}

export interface SignedInAccountReadOptions {
  readonly staleTime?: number;
  readonly retry?: false;
  readonly networkMode?: NetworkMode;
}

export async function readSignedInAccount(
  options: SignedInAccountReadOptions = {},
): Promise<SignedInAccount> {
  const answer = await readShellQuery({ ...signedInSessionQueryOptions(), ...options });
  if (answer.status === 'signed-out') throw new AccountSessionSignedOut();
  const profile = signedInAccountQueryOptions(answer.account.accountId);
  return (
    queryClient.getQueryData(profile.queryKey) ??
    readShellQuery({ ...profile, ...(options.retry === false ? { retry: false } : {}) })
  );
}

export function knownSignedInAccount(): SignedInAccount | undefined {
  const accountId = signedInAccountIdOf(queryClient.getQueryData(SIGNED_IN_SESSION_KEY));
  return accountId === null
    ? undefined
    : queryClient.getQueryData<SignedInAccount>(signedInAccountQueryOptions(accountId).queryKey);
}

function knownSignedInAccountId(): string | null {
  if (hasAccountSessionEnded()) return null;
  return signedInAccountIdOf(queryClient.getQueryData(SIGNED_IN_SESSION_KEY));
}

function knownSignedInEmail(): string | null {
  if (hasAccountSessionEnded()) return null;
  return knownSignedInAccount()?.email ?? null;
}

function subscribeKnownSignedInEmail(listener: () => void): () => void {
  const stopQueries = queryClient.getQueryCache().subscribe(listener);
  const stopSession = subscribeAccountSession(listener);
  return () => {
    stopQueries();
    stopSession();
  };
}

export function useKnownSignedInEmail({ load }: { readonly load: boolean }): string | null {
  const accountId = useSyncExternalStore(
    subscribeKnownSignedInEmail,
    knownSignedInAccountId,
    knownSignedInAccountId,
  );
  const email = useSyncExternalStore(
    subscribeKnownSignedInEmail,
    knownSignedInEmail,
    knownSignedInEmail,
  );
  useEffect(() => {
    if (!load || accountId === null) return;
    queryClient.query(signedInAccountQueryOptions(accountId)).catch(() => undefined);
  }, [load, accountId]);
  return email;
}

export interface SignedInAccountRead {
  readonly data: SignedInAccount | undefined;
  readonly error: Error | null;
  readonly isError: boolean;
  readonly status: 'pending' | 'error' | 'success';
  readonly errorUpdatedAt: number;
  readonly isFetching: boolean;
  refetch(): Promise<{ readonly isError: boolean }>;
}

export function useSignedInAccount(): SignedInAccountRead {
  const ended = useAccountSessionEnded();
  const session = useQuery({ ...signedInSessionQueryOptions(), enabled: !ended });
  const accountId = signedInAccountIdOf(session.data);
  const profile = useQuery({
    ...(accountId === null ? skippedAccountQuery : signedInAccountQueryOptions(accountId)),
    enabled: !ended && accountId !== null,
  });
  if (accountId === null)
    return {
      data: undefined,
      error: session.error,
      isError: session.isError,
      status: session.isError ? 'error' : 'pending',
      errorUpdatedAt: session.errorUpdatedAt,
      isFetching: session.isFetching,
      refetch: session.refetch,
    };
  return profile;
}

const SHARED_FILES_PAGE_SIZE = 50;

type SharedFilesPage = Awaited<ReturnType<PublicApiClient['me']['sharedDocuments']['list']>>;

interface SharedFilesRead {
  readonly items: SharedFilesPage['items'];
}

function datedAccountClient(accountId: string) {
  let dated: string | null = null;
  const { transport } = accountClients(accountId);
  const api = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'full',
    ...transport,
    fetch: async (url, init) => {
      const response = await transport.fetch(url, { ...init, cache: 'no-store' });
      dated = response.headers.get('date');
      return response;
    },
  });
  const answeredAt = (): number | null => httpDateMs(dated);
  return { api, answeredAt };
}

async function readShellArrivals(
  accountId: string,
  previous: ShellArrivalsRead | undefined,
  signal: AbortSignal,
): Promise<ShellArrivalsRead> {
  const { api, answeredAt } = datedAccountClient(accountId);
  const read = await readArrivals(
    (request) => api.me.notifications.list(request, { signal }),
    previous?.mark,
  );
  return { ...read, serverNow: answeredAt() };
}

async function readSharedFiles(
  accountApi: PublicApiClient,
  signal: AbortSignal,
): Promise<SharedFilesRead> {
  const list = (input: Parameters<PublicApiClient['me']['sharedDocuments']['list']>[0]) =>
    accountApi.me.sharedDocuments.list(input, { signal });
  const items: SharedFilesRead['items'][number][] = [];
  for await (const file of paginate(list, { limit: SHARED_FILES_PAGE_SIZE })) items.push(file);
  return { items };
}

export function rereadSharedFiles(accountId: string): Promise<SharedFilesRead> {
  const options = shellQueries(accountId).sharedFiles();
  void queryClient.invalidateQueries({ queryKey: options.queryKey });
  return readShellQuery(options);
}

export function shellNotificationsSource(accountId: string): NotificationsSource {
  return { accountId, connect: async () => shellAccountApi(accountId).me.notifications };
}

export function shellQueries(accountId: string) {
  const accountApi = shellAccountApi(accountId);
  return {
    workspaces: () => workspaceListReadOptions({ accountApi }, { accountId }),
    brain: (brainId: string) => brainReadOptions({ accountApi }, { accountId, brainId }),
    brains: (workspaceId: string) =>
      queryOptions({
        ...workspaceBrainsReadOptions(shellSettingsWriteHost(accountId), {
          accountId,
          workspaceId,
        }),
        refetchInterval: ({ state: { data, status } }) => {
          if (data === undefined) return false;
          if (data.reopening) return settingUpPollInterval(status === 'error');
          return settingUpPoll(shellBrains(data), status === 'error');
        },
      }),
    workspaceUsage: (workspaceId: string) =>
      workspaceUsageReadOptions({ accountApi }, { accountId, workspaceId }),
    largestBrains: (workspaceId: string, sortBy?: BrainBytesSort) =>
      largestBrainsReadOptions({ accountApi }, { accountId, workspaceId }, sortBy),
    lastOpenedReadyBrain: (workspaceId: string) =>
      lastOpenedReadyBrainReadOptions({ accountApi }, { accountId, workspaceId }),
    sharedFiles: () =>
      queryOptions({
        queryKey: [accountQueryPrefix(accountId), 'shared-files'] as const,
        networkMode: 'offlineFirst',
        retry: retryTransientOnceWhileOnline,
        queryFn: ({ signal }) => readSharedFiles(accountApi, signal),
      }),
    unreadCount: (workspaceId: string | null) =>
      unreadCountOptions(shellNotificationsSource(accountId), workspaceId),
    unreadCounts: (workspaceId: string | null) =>
      unreadCountsOptions(shellNotificationsSource(accountId), workspaceId),
    newNotifications: () => {
      const queryKey = [accountQueryPrefix(accountId), 'new-notifications'] as const;
      return queryOptions({
        queryKey,
        networkMode: 'offlineFirst',
        retry: retryTransientOnceWhileOnline,
        refetchInterval: NEW_NOTIFICATIONS_POLL_MS,
        queryFn: ({ signal }) =>
          watchingAccountSession({
            next: () =>
              readShellArrivals(
                accountId,
                queryClient.getQueryData<ShellArrivalsRead>(queryKey),
                signal,
              ),
          }),
      });
    },
    planOffers: () => planOffersReadOptions({ accountApi }, { accountId }),
    invitationsForYou: () => invitationsForYouReadOptions({ accountApi }, { accountId }),
    fileInvitationsForYou: () => fileInvitationsForYouReadOptions({ accountApi }, { accountId }),
    companyWorkspaces: () => companyWorkspacesReadOptions({ accountApi }, { accountId }),
  };
}

export function followCloudConnectionInQueries(): void {
  onlineManager.setEventListener((setOnline) => {
    const follow = () => setOnline(cloudConnection() !== 'offline');
    follow();
    return subscribeCloudConnection(follow);
  });
}

function readQueryOnline(): boolean {
  return onlineManager.isOnline();
}

export function useQueryOnline(): boolean {
  return useSyncExternalStore(onlineManager.subscribe, readQueryOnline, readQueryOnline);
}
