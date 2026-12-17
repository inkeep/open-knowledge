import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import {
  type QueryKey,
  type QueryState,
  queryOptions,
  type UseQueryResult,
  useQueries,
  useQuery,
} from '@tanstack/react-query';
import { useState } from 'react';
import { type LinkedAsset, linkedAsset } from '@/lib/asset-read';
import { type LinkedAssetVersion, linkedAssetVersion } from '@/lib/asset-versions-client';
import { getShownBrain, type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import { retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { readKey } from '@/lib/data/settings-keys';
import { msUntil } from '@/lib/time';

export type AssetLinkRead = LinkedAsset;

const READ_AGAIN_BEFORE_EXPIRY_MS = 60_000;

export interface AssetLinkTarget {
  readonly brain: CloudBrainRef;
  readonly path: string;
  readonly listedVersion: string | undefined;
}

export interface AssetVersionLinkTarget {
  readonly brain: CloudBrainRef;
  readonly assetId: string;
  readonly storedVersion: string;
}

type LinkedRead = AssetLinkRead | LinkedAssetVersion;

export interface AssetLinkSource {
  readonly src: string | undefined;
  readonly attempt: number;
  readonly failed: boolean;
  readonly expiresAt: string | undefined;
  readonly loaded: (src: string) => void;
  readonly loadFailed: (src: string) => void;
  readonly retry: () => Promise<{ readonly isError: boolean }>;
}

type AttemptPhase = 'first' | 'reading-again' | 'second' | 'gave-up';

interface Attempt {
  readonly target: string | null;
  readonly phase: AttemptPhase;
  readonly pinned: { readonly link: string; readonly expiresAt: string } | null;
  readonly count: number;
}

function cloudBrainOnDesktop(shown: ShownBrain | null): CloudBrainRef | null {
  if (typeof window === 'undefined' || window.okDesktop === undefined) return null;
  return shown?.kind === 'cloud' ? shown.brain : null;
}

export function shownCloudBrainOnDesktop(): CloudBrainRef | null {
  return cloudBrainOnDesktop(getShownBrain());
}

export function useShownCloudBrainOnDesktop(): CloudBrainRef | null {
  return cloudBrainOnDesktop(useShownBrain());
}

function linkInput(target: AssetLinkTarget) {
  return { brainId: target.brain.brainId, path: target.path };
}

function versionLinkParams(target: AssetVersionLinkTarget) {
  return {
    brainId: target.brain.brainId,
    assetId: target.assetId,
    version: target.storedVersion,
  };
}

function assetLinkKey(target: AssetLinkTarget): QueryKey {
  return [
    ...readKey(target.brain.account.accountId, ['brains', 'assets', 'lookup'], linkInput(target)),
    target.listedVersion ?? null,
  ];
}

function versionLinkKey(target: AssetVersionLinkTarget): QueryKey {
  return readKey(
    target.brain.account.accountId,
    ['brains', 'assets', 'versions', 'get'],
    versionLinkParams(target),
  );
}

const STORED_BYTES_REFUSED: ReadonlySet<number> = new Set([403, 404, 410]);

export class StoredVersionUnreadableError extends Error {
  readonly status: number;

  constructor(status: number) {
    super(`The stored bytes of this version answered ${status}`);
    this.name = 'StoredVersionUnreadableError';
    this.status = status;
  }
}

async function readVersionLink(
  target: AssetVersionLinkTarget,
  signal: AbortSignal,
): Promise<LinkedAssetVersion> {
  const read = linkedAssetVersion(
    await configuredClients()
      .cloudBrain(target.brain)
      .api.brains.assets.versions.get(
        { params: versionLinkParams(target), query: { includeDownloadLink: true } },
        { signal },
      ),
  );
  const probe = await fetch(read.link, { method: 'HEAD', cache: 'no-store', signal }).catch(
    () => null,
  );
  if (probe !== null && STORED_BYTES_REFUSED.has(probe.status))
    throw new StoredVersionUnreadableError(probe.status);
  return read;
}

function freshFor(read: LinkedRead | undefined, readAt: number): number {
  const left = read === undefined ? null : msUntil(read.expiresAt, readAt);
  return left === null ? 0 : left - READ_AGAIN_BEFORE_EXPIRY_MS;
}

const LINK_READ_POLICY = {
  networkMode: 'offlineFirst',
  retry: retryTransientOnceWhileOnline,
  refetchOnWindowFocus: false,
  refetchOnReconnect: false,
  meta: { diagnostic: 'asset-link' },
} as const;

function assetLinkReadOptions(target: AssetLinkTarget) {
  return queryOptions<AssetLinkRead, Error, AssetLinkRead, QueryKey>({
    queryKey: assetLinkKey(target),
    queryFn: ({ signal }) => readMemberAsset(target.brain, target.path, signal),
    staleTime: (query) => freshFor(query.state.data, query.state.dataUpdatedAt),
    ...LINK_READ_POLICY,
  });
}

export async function readMemberAsset(
  brain: CloudBrainRef,
  path: string,
  signal: AbortSignal,
): Promise<AssetLinkRead> {
  return linkedAsset(
    await configuredClients()
      .cloudBrain(brain)
      .api.brains.assets.lookup(
        { brainId: brain.brainId, path, includeDownloadLink: true },
        { signal },
      ),
  );
}

function versionLinkReadOptions(target: AssetVersionLinkTarget) {
  return queryOptions<LinkedAssetVersion, Error, LinkedAssetVersion, QueryKey>({
    queryKey: versionLinkKey(target),
    queryFn: ({ signal }) => readVersionLink(target, signal),
    staleTime: (query) => freshFor(query.state.data, query.state.dataUpdatedAt),
    ...LINK_READ_POLICY,
  });
}

function noTarget<T>(kind: string) {
  return queryOptions<T, Error, T, QueryKey>({
    queryKey: ['asset-link', 'none', kind],
    queryFn: () => Promise.reject(new Error('No asset link target')),
    enabled: false,
  });
}

const NO_ASSET = noTarget<AssetLinkRead>('asset');
const NO_VERSION = noTarget<LinkedAssetVersion>('version');

export function readAssetLink(target: AssetLinkTarget, again: boolean): Promise<AssetLinkRead> {
  const options = assetLinkReadOptions(target);
  return queryClient.query(again ? { ...options, staleTime: 0 } : options);
}

function firstAttempt(target: string | null): Attempt {
  return { target, phase: 'first', pinned: null, count: 0 };
}

export interface MemberAssetLinkSource extends AssetLinkSource {
  readonly unreachable: boolean;
}

export function useAssetLinkSource(target: AssetLinkTarget | null): MemberAssetLinkSource {
  const query = useQuery(target === null ? NO_ASSET : assetLinkReadOptions(target), queryClient);
  const source = useLinkSource(
    query,
    target === null ? null : JSON.stringify(assetLinkKey(target)),
  );
  const unreachable =
    target !== null &&
    source.src === undefined &&
    memberReadWentUnanswered({
      status: query.status,
      fetchStatus: query.fetchStatus,
      error: query.error,
      fetchFailureReason: query.failureReason,
    });
  return { ...source, failed: source.failed || unreachable, unreachable };
}

type MemberRead = Pick<
  QueryState<unknown, Error>,
  'status' | 'fetchStatus' | 'error' | 'fetchFailureReason'
>;

export function memberReadWentUnanswered(read: MemberRead): boolean {
  if (read.status === 'error' && read.fetchStatus === 'idle') return wentUnanswered(read.error);
  if (read.fetchStatus === 'paused') return wentUnanswered(read.fetchFailureReason);
  return false;
}

function wentUnanswered(error: Error | null): boolean {
  const failure = classifyPublicApiError(error);
  return (
    failure.source === 'transport' && (failure.kind === 'network' || failure.kind === 'timeout')
  );
}

export interface AssetLinkSet {
  readonly linkOf: (path: string) => string | undefined;
  readonly settled: boolean;
  readonly attempt: number;
  readonly loadFailed: (src: string) => void;
  readonly retry: () => void;
}

export function useAssetLinkSet(targets: readonly AssetLinkTarget[]): AssetLinkSet {
  const queries = useQueries(
    { queries: targets.map((target) => assetLinkReadOptions(target)) },
    queryClient,
  );
  const [failedLinks, setFailedLinks] = useState<ReadonlySet<string>>(() => new Set());
  const [readAgain, setReadAgain] = useState<ReadonlySet<string>>(() => new Set());
  const members = targets.map((target, index) => {
    const query = queries[index];
    const link = query.data?.link;
    return {
      path: target.path,
      identity: JSON.stringify(assetLinkKey(target)),
      query,
      link: link === undefined || failedLinks.has(link) ? undefined : link,
    };
  });
  return {
    linkOf: (path) => members.find((member) => member.path === path)?.link,
    settled: members.every(({ identity, query }) =>
      readAgain.has(identity)
        ? !query.isFetching
        : query.data !== undefined || query.isError || query.fetchStatus === 'paused',
    ),
    attempt: readAgain.size,
    loadFailed(src) {
      const member = members.find((candidate) => candidate.link === src);
      if (member === undefined) return;
      setFailedLinks((links) => new Set(links).add(src));
      if (readAgain.has(member.identity)) return;
      setReadAgain((identities) => new Set(identities).add(member.identity));
      void member.query.refetch({ cancelRefetch: false });
    },
    retry() {
      const unlinked = members.filter((member) => member.link === undefined);
      if (unlinked.length === 0) return;
      const forgiven = new Set(unlinked.map((member) => member.query.data?.link));
      setFailedLinks((links) => new Set([...links].filter((link) => !forgiven.has(link))));
      setReadAgain((identities) => {
        const next = new Set(identities);
        for (const member of unlinked) next.add(member.identity);
        return next;
      });
      for (const member of unlinked) void member.query.refetch({ cancelRefetch: false });
    },
  };
}

export interface VersionLink {
  readonly source: AssetLinkSource;
  readonly read: LinkedAssetVersion | undefined;
  readonly error: Error | null;
  readonly readAgain: () => void;
}

export function useVersionLink(target: AssetVersionLinkTarget | null): VersionLink {
  const query = useQuery(
    target === null ? NO_VERSION : versionLinkReadOptions(target),
    queryClient,
  );
  const source = useLinkSource(
    query,
    target === null ? null : JSON.stringify(versionLinkKey(target)),
  );
  return {
    source,
    read: query.data,
    error: query.isError ? query.error : null,
    readAgain: () => void query.refetch(),
  };
}

function useLinkSource<R extends LinkedRead>(
  query: UseQueryResult<R>,
  identity: string | null,
): AssetLinkSource {
  const [held, setHeld] = useState<Attempt>(() => firstAttempt(identity));
  const attempt = held.target === identity ? held : firstAttempt(identity);
  if (attempt !== held) setHeld(attempt);

  const current = query.data;
  const failed =
    attempt.phase === 'gave-up' ||
    (attempt.phase !== 'reading-again' && query.isError && current === undefined);
  const src =
    failed || attempt.phase === 'reading-again'
      ? undefined
      : (attempt.pinned?.link ?? current?.link);
  const expiresAt = attempt.pinned?.expiresAt ?? current?.expiresAt;

  const readAgain = async (from: Attempt): Promise<{ readonly isError: boolean }> => {
    const next: Attempt = { ...from, phase: 'reading-again', pinned: null, count: from.count + 1 };
    setHeld(next);
    const result = await query.refetch({ cancelRefetch: false });
    const isError = result.status === 'error';
    setHeld((now) =>
      now.target === next.target && now.count === next.count
        ? { ...now, phase: isError ? 'gave-up' : 'second' }
        : now,
    );
    return { isError };
  };

  return {
    src,
    attempt: attempt.count,
    failed,
    expiresAt,
    loaded(loadedSrc) {
      if (loadedSrc !== src || current?.link !== loadedSrc) return;
      if (attempt.phase === 'first' && attempt.pinned?.link === loadedSrc) return;
      setHeld({
        ...attempt,
        phase: 'first',
        pinned: { link: loadedSrc, expiresAt: current.expiresAt },
      });
    },
    loadFailed(failedSrc) {
      if (failedSrc !== src) return;
      if (attempt.phase === 'second') setHeld({ ...attempt, phase: 'gave-up' });
      else void readAgain(attempt);
    },
    retry: () => readAgain(attempt),
  };
}
