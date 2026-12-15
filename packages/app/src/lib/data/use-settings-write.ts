import {
  hashKey,
  matchMutation,
  type QueryClient,
  type QueryKey,
  type UseMutationOptions,
  useMutation,
  useQueryClient,
} from '@tanstack/react-query';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { type SettingsScope, settingsScopeKey } from '@/lib/data/settings-keys';
import {
  latestCommittedValue,
  latestPendingLeaf,
  prepareSettingsCommit,
  type SettingLeaf,
  type SettingsCommit,
  type SettingsCommitOptions,
  type SettingsWrite,
  SettingsWriteError,
  type SettingsWriteFailure,
  type SettingsWriteHost,
  type SettingsWriteReport,
  type SettingsWriteTrack,
  settingsWriteOptions,
  settingsWriteTrack,
  settledUnconfirmedCommit,
} from '@/lib/data/settings-write';
import {
  createSettingsWriteNotice,
  type SettingsWritePlace,
} from '@/lib/data/settings-write-notice';

export type SettingsWriteStatus = 'idle' | 'not-saved' | 'unconfirmed';

export interface SettingsCommitHandlers<TRead> extends SettingsCommitOptions {
  readonly onSaved?: (read: TRead) => void;
  readonly onFailed?: (error: SettingsWriteError) => void;
}

export interface SettingsWriteRun<TIntent, TRead> {
  readonly operation: string;
  readonly identity: QueryKey;
  readonly noticeIdentity?: QueryKey;
  readonly track: SettingsWriteTrack<TRead>;
  readonly leaves: (intent: TIntent) => readonly SettingLeaf[];
  readonly options: (
    report: SettingsWriteReport<TIntent>,
  ) => UseMutationOptions<TRead, SettingsWriteError, SettingsCommit<TIntent>>;
}

export interface SettingsWriteState<TIntent, TRead> {
  readonly commit: (intent: TIntent, handlers?: SettingsCommitHandlers<TRead>) => boolean;
  readonly status: SettingsWriteStatus;
  readonly failure: SettingsWriteError['failure'] | undefined;
  readonly saving: boolean;
  readonly showFailureInPlace: (failure: string | null) => void;
}

interface SettledVerdict {
  readonly error: SettingsWriteError;
  readonly settled: 'saved' | 'not-saved';
}

interface WriteOwner {
  readonly onScreen: () => boolean;
  readonly attend: () => () => void;
}

function createWriteOwner(): WriteOwner {
  let attended = false;
  return {
    onScreen: () => attended,
    attend: () => {
      attended = true;
      return () => {
        attended = false;
      };
    },
  };
}

function failedStatus(
  error: SettingsWriteError,
  settled: 'saved' | 'not-saved' | undefined,
): SettingsWriteStatus {
  switch (error.failure.kind) {
    case 'superseded':
      return 'idle';
    case 'unanswered':
      if (settled === undefined) return 'unconfirmed';
      return settled === 'saved' ? 'idle' : 'not-saved';
    default:
      return 'not-saved';
  }
}

export function useSettingsWriteRun<TIntent, TRead>(
  run: SettingsWriteRun<TIntent, TRead>,
  place?: SettingsWritePlace,
  refusal?: SettingsWriteFailure,
): SettingsWriteState<TIntent, TRead> {
  const client = useQueryClient();
  const [owner] = useState(createWriteOwner);
  useEffect(() => owner.attend(), [owner]);

  const settingKey = [
    ...run.identity,
    ...(run.noticeIdentity ?? []),
    ...(place?.identity !== undefined
      ? [place.identity]
      : run.noticeIdentity === undefined
        ? [place?.setting]
        : []),
  ];
  const noticeId = hashKey(['ok-settings-write', ...settingKey]);
  const savedId = hashKey(['ok-settings-saved', ...settingKey]);
  const [notices, setNotices] = useState(() => ({
    key: noticeId,
    report: createSettingsWriteNotice({ failureId: noticeId, savedId }),
  }));
  if (notices.key !== noticeId)
    setNotices({
      key: noticeId,
      report: createSettingsWriteNotice({ failureId: noticeId, savedId }),
    });
  const notice = notices.report;
  const featureOwned = place?.completionNotice === 'feature';
  const reported = featureOwned ? undefined : place;
  const mutation = useMutation(
    run.options({
      failure: (error) => {
        if (reported !== undefined) notice.failure(reported, error.failure, owner.onScreen());
      },
      saved: (commit) => {
        if (reported !== undefined)
          notice.saved({
            place: reported,
            confirmation: commit.confirmation,
            controlShown: owner.onScreen(),
          });
      },
    }),
  );

  const resourceHash = hashKey(run.track.resource);
  const awaitsReadback = mutation.error?.failure.kind === 'unanswered';
  const read = useSyncExternalStore(
    (notify) =>
      awaitsReadback
        ? client.getQueryCache().subscribe(({ query }) => {
            if (query.queryHash === resourceHash) notify();
          })
        : () => {},
    () => (awaitsReadback ? client.getQueryCache().get<TRead>(resourceHash)?.state : undefined),
  );

  const judged =
    mutation.error === null ? undefined : settledUnconfirmedCommit(run.track, mutation.error, read);
  const [verdict, setVerdict] = useState<SettledVerdict | null>(null);
  if (mutation.error !== null && judged !== undefined && verdict?.error !== mutation.error)
    setVerdict({ error: mutation.error, settled: judged });
  const settled = verdict !== null && verdict.error === mutation.error ? verdict.settled : judged;
  const status: SettingsWriteStatus =
    mutation.error === null ? 'idle' : failedStatus(mutation.error, settled);

  useEffect(() => {
    if (reported === undefined || !mutation.isError || settled !== 'saved') return;
    notice.settled({
      error: mutation.error,
      place: reported,
      confirmation: mutation.variables.confirmation,
      controlShown: owner.onScreen(),
    });
  }, [mutation.error, mutation.isError, mutation.variables, notice, owner, reported, settled]);

  const commit = (
    intent: TIntent,
    { closingPage, confirmation, onSaved, onFailed }: SettingsCommitHandlers<TRead> = {},
  ): boolean => {
    const prepared = prepareSettingsCommit(client, run.track, intent, run.leaves(intent), {
      closingPage,
      confirmation,
    });
    if (prepared === undefined) return false;
    notice.begin();
    if (refusal !== undefined) {
      const error = new SettingsWriteError(run.operation, refusal);
      queueMicrotask(() => {
        if (reported !== undefined) notice.failure(reported, refusal, owner.onScreen());
        onFailed?.(error);
      });
    } else if (featureOwned) {
      void mutation
        .mutateAsync(prepared)
        .then(onSaved, (error: SettingsWriteError) => onFailed?.(error));
    } else {
      mutation.mutate(prepared, { onSuccess: onSaved, onError: onFailed });
    }
    return true;
  };

  return {
    commit,
    status,
    failure: mutation.error?.failure,
    saving: mutation.isPending,
    showFailureInPlace: notice.failureInPlace,
  };
}

export function useSettingsWrite<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  host: SettingsWriteHost,
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  place: SettingsWritePlace,
): SettingsWriteState<TIntent, TRead> {
  return useSettingsWriteRun(
    {
      operation: write.operation,
      identity: [write.operation, ...settingsScopeKey(scope)],
      track: settingsWriteTrack(write, scope),
      leaves: write.settings,
      options: (report) => settingsWriteOptions(host, write, scope, report),
    },
    place,
  );
}

function useWriteTrackValue<TRead, TValue>(
  track: SettingsWriteTrack<TRead>,
  read: (client: QueryClient) => TValue,
): TValue {
  const client = useQueryClient();
  const resourceHash = hashKey(track.resource);
  const { mutationKey } = track;
  return useSyncExternalStore(
    (notify) => {
      const stopQueries = client.getQueryCache().subscribe(({ query }) => {
        if (query.queryHash === resourceHash) notify();
      });
      const stopMutations = client.getMutationCache().subscribe((event) => {
        if (
          event.mutation !== undefined &&
          matchMutation({ mutationKey, exact: true }, event.mutation)
        )
          notify();
      });
      return () => {
        stopQueries();
        stopMutations();
      };
    },
    () => read(client),
  );
}

export function useCommittedSetting<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  path: string,
): unknown {
  const track = settingsWriteTrack(write, scope);
  return useWriteTrackValue(track, (client) => latestCommittedValue(client, track, path));
}

export function usePendingSetting<TScope extends SettingsScope, TIntent, TAnswer, TRead>(
  write: SettingsWrite<TScope, TIntent, TAnswer, TRead>,
  scope: TScope,
  path: string,
): SettingLeaf | undefined {
  const track = settingsWriteTrack(write, scope);
  return useWriteTrackValue(track, (client) => latestPendingLeaf(client, track, path));
}
