import type { Brain, LocalBrain } from '@inkeep/openknowledge-core/public-api';
import { hashKey, queryOptions } from '@tanstack/react-query';
import {
  classifySettingsWriteFailure,
  type SettingLeaf,
  SettingsWriteError,
  type SettingsWriteTrack,
  sendUnrevisioned,
} from '@/lib/data/settings-write';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';
import type { SettingsWriteRun } from '@/lib/data/use-settings-write';
import { scopeCutOf } from '@/lib/public-api-client';
import {
  type BrainConnection,
  type BrainSettingsPlace,
  connectSettingsPlace,
  settingsPlaceKey,
} from './settings-root';

export type LocalBrainRecord = Omit<LocalBrain, 'description'> & {
  readonly description?: string;
};

function localRecord(record: Brain): LocalBrainRecord {
  if (record.kind !== 'local') throw new Error('Expected a brain kept on this computer.');
  return record;
}

function readRecord({ api, brainId }: BrainConnection, signal?: AbortSignal) {
  return api.brains.get({ brainId }, { signal }).then(localRecord);
}

export function localBrainRecordReadOptions(place: BrainSettingsPlace) {
  return queryOptions({
    queryKey: [...settingsPlaceKey(place), 'brain-record'],
    queryFn: async ({ signal }) => readRecord(await connectSettingsPlace(place), signal),
    networkMode: 'always',
    staleTime: 0,
  });
}

export type LocalBrainDetailsIntent =
  | { readonly name: string; readonly description?: string }
  | { readonly name?: string; readonly description: string };

function localBrainDetailLeaves(intent: LocalBrainDetailsIntent): SettingLeaf[] {
  return [
    ...(intent.name === undefined ? [] : [{ path: 'name', value: intent.name }]),
    ...(intent.description === undefined
      ? []
      : [{ path: 'description', value: intent.description }]),
  ];
}

export function localBrainDetailsRun(
  place: BrainSettingsPlace,
): SettingsWriteRun<LocalBrainDetailsIntent, LocalBrainRecord> {
  const operation = 'brains.update';
  const resource = localBrainRecordReadOptions(place).queryKey;
  const track: SettingsWriteTrack<LocalBrainRecord> = {
    resource,
    mutationKey: [operation, ...resource],
    settingOf: (brain, path) =>
      path === 'name' ? brain.name : path === 'description' ? brain.description : undefined,
  };
  const staleReads = [thisComputerBrainsReadOptions().queryKey];
  const superseded = (cause?: unknown) =>
    new SettingsWriteError(operation, { kind: 'superseded' }, cause);
  return {
    operation,
    identity: track.mutationKey,
    track,
    leaves: localBrainDetailLeaves,
    options: (report) => ({
      mutationKey: track.mutationKey,
      scope: { id: hashKey(resource) },
      networkMode: 'offlineFirst',
      retry: false,
      meta: {
        staleReads,
        failureReads: (error) =>
          error instanceof SettingsWriteError && error.failure.kind === 'unanswered'
            ? [resource, ...staleReads]
            : [],
        reportFailure: (error) => {
          if (error instanceof SettingsWriteError) report.failure?.(error);
        },
      },
      onSuccess: (_answer, commit) => report.saved?.(commit),
      mutationFn: async (commit, { client }) => {
        const read = client
          .getQueryCache()
          .find<LocalBrainRecord>({ queryKey: resource, exact: true });
        const requireCurrent = () => {
          const current = read?.state.data;
          if (
            read === undefined ||
            current === undefined ||
            client.getQueryCache().get(read.queryHash) !== read
          )
            throw superseded();
          return current;
        };
        try {
          requireCurrent();
          const connection = await connectSettingsPlace(place).catch((error: unknown) => {
            if (scopeCutOf(error) === 'not-sent') throw superseded(error);
            throw new SettingsWriteError(operation, { kind: 'failed' }, error);
          });
          return await sendUnrevisioned(
            {
              operation,
              resource,
              client,
              current: requireCurrent(),
              classify: (error) =>
                scopeCutOf(error) === 'not-sent'
                  ? { kind: 'superseded' }
                  : classifySettingsWriteFailure(operation, error),
              send: (intent) =>
                connection.api.brains
                  .update({
                    brainId: connection.brainId,
                    ...(intent.name === undefined ? {} : { name: intent.name }),
                    ...(intent.description === undefined
                      ? {}
                      : { description: intent.description }),
                  })
                  .then(localRecord),
              reread: () => readRecord(connection),
              settingOf: track.settingOf,
              store: (answer) => answer,
            },
            commit,
          );
        } catch (error) {
          if (!(error instanceof SettingsWriteError)) throw error;
          throw new SettingsWriteError(error.operation, error.failure, error.cause, {
            leaves: commit.leaves,
            readVersion: client.getQueryState(resource)?.dataUpdateCount,
          });
        }
      },
    }),
  };
}
