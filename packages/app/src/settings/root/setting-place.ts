import { accountKey } from '@inkeep/openknowledge-core/names';
import {
  type AccountSettingsList,
  BRAIN_SETTINGS,
  type BrainSettingsList,
  type DeviceBrainSettingsList,
  type DeviceSettingsList,
  type SettingsChange,
} from '@inkeep/openknowledge-core/settings';
import { hashKey, type QueryClient } from '@tanstack/react-query';
import { publishAccountSettings } from '@/lib/account-settings-publications';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import {
  type PersonalSettingsReading,
  PersonalSettingsSignedOut,
} from '@/lib/data/clients/personal-settings-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { readAgain } from '@/lib/data/read-again';
import { decodeSettingsResponse } from '@/lib/data/settings-reads';
import {
  classifySettingsChangeFailure,
  type SettingsCommit,
  SettingsWriteError,
  type SettingsWriteTrack,
  settingsCommitVerdict,
} from '@/lib/data/settings-write';
import type { SettingsWriteRun } from '@/lib/data/use-settings-write';
import { scopeCutOf } from '@/lib/public-api-client';
import { brainSettingsReadOptions, readBrainSettings } from './brain-settings';
import { deviceBrainSettingsReadOptions } from './device-brain-settings';
import { deviceSettingsReadOptions } from './device-settings';
import { personalSettingsReadOptions } from './personal-settings';
import {
  type NamedSettingsChange,
  type NamedSettingsReading,
  type SettingName,
  settingPer,
} from './setting-names';
import {
  type BrainSettingsPlace,
  type PersonalSettingsPlace,
  type SettingsPlace,
  type SettingsPlaces,
  settingsPlaceKey,
} from './settings-root';
import { observesStoredChoice, storedChoice } from './stored-choice';

export type SettingsSnapshot = NamedSettingsReading &
  Pick<PersonalSettingsReading, 'cloudUnreachable' | 'savedThemesInUse'>;

export class SettingsChangeNotSaved extends Error {
  readonly answer: SettingsSnapshot;

  constructor(answer: SettingsSnapshot, message: string) {
    super(message);
    this.answer = answer;
  }
}

export type SettingReadState = 'current' | 'last-known' | 'loading' | 'refused' | 'not-served';

interface ObservedSettingsRead {
  readonly data: SettingsSnapshot | undefined;
  readonly isError: boolean;
  readonly errorUpdateCount: number;
}

interface SettingsReadHealth {
  readonly state: SettingReadState;
  readonly availability: 'ready' | 'waiting' | 'failed';
}

function snapshotReadHealth(served: boolean, read: ObservedSettingsRead): SettingsReadHealth {
  if (!served) return { state: 'not-served', availability: 'waiting' };
  if (read.data === undefined) {
    return {
      state: read.errorUpdateCount > 0 ? 'refused' : 'loading',
      availability: read.isError ? 'failed' : 'waiting',
    };
  }
  return {
    state: read.isError || read.data.cloudUnreachable !== undefined ? 'last-known' : 'current',
    availability: 'ready',
  };
}

export function settingPlaceRead(places: SettingsPlaces, name: SettingName, settingUp = false) {
  const per = settingPer(name);
  switch (per) {
    case 'brain': {
      const options = brainSettingsReadOptions(places.brain);
      return {
        options: settingUp ? { ...options, enabled: false } : options,
        health: (read: ObservedSettingsRead) => snapshotReadHealth(places.brain !== null, read),
      };
    }
    case 'account':
      return {
        options: personalSettingsReadOptions(places.account ?? null),
        health: (read: ObservedSettingsRead) => snapshotReadHealth(places.account != null, read),
      };
    case 'deviceBrain':
    case 'device': {
      const place = per === 'deviceBrain' ? places.deviceBrain : places.device;
      return {
        options:
          per === 'deviceBrain'
            ? deviceBrainSettingsReadOptions(places.deviceBrain)
            : deviceSettingsReadOptions(places.device),
        health: (read: ObservedSettingsRead): SettingsReadHealth => {
          const health = snapshotReadHealth(place !== null, read);
          if (!place || (!place.unavailable && !read.isError)) return health;
          return {
            state: read.data === undefined ? health.state : 'last-known',
            availability: place.unavailable ? 'waiting' : 'failed',
          };
        },
      };
    }
  }
}

function sessionHasReplacedPlace(queries: QueryClient, { person }: PersonalSettingsPlace): boolean {
  const session = queries.getQueryData<SessionAnswer>(SIGNED_IN_SESSION_KEY);
  if (session === undefined) return false;
  if (session.status === 'signed-out') return person !== 'device';
  return person === 'device' || accountKey(session.account) !== accountKey(person);
}

async function connectBrain(place: BrainSettingsPlace, closingPage: boolean) {
  const connection = await place.connect(place.brain, closingPage);
  return {
    read: () => readBrainSettings(connection),
    change: async (request: SettingsChange<BrainSettingsList>) =>
      decodeSettingsResponse(
        BRAIN_SETTINGS,
        await connection.api.brains.settings.update({ ...request, brainId: connection.brainId }),
        'brains.settings.update',
      ),
  };
}

async function changeSettings(
  queries: QueryClient,
  track: SettingsWriteTrack<SettingsSnapshot>,
  operation: string,
  place: SettingsPlace,
  commit: SettingsCommit<NamedSettingsChange>,
): Promise<SettingsSnapshot> {
  const filter = { queryKey: track.resource, exact: true };
  const cache = queries.getQueryCache();
  const read = cache.find<SettingsSnapshot>(filter);
  const requireCurrent = (cause?: unknown) => {
    if (
      read?.state.data === undefined ||
      cache.get(read.queryHash) !== read ||
      ('person' in place &&
        (read.meta?.personalSettingsPlace !== place || sessionHasReplacedPlace(queries, place)))
    )
      throw new SettingsWriteError(operation, { kind: 'superseded' }, cause);
    return read.state;
  };
  try {
    requireCurrent();
    const intent = commit.intent;
    const request = {
      set: intent.set,
      reset: intent.reset === undefined ? undefined : [...intent.reset],
    };
    let reread: () => Promise<SettingsSnapshot>;
    let send: () => Promise<SettingsSnapshot>;
    if ('person' in place) {
      reread = () => place.client.read();
      send = () =>
        place.client.change(request as SettingsChange<AccountSettingsList>, commit.closingPage);
    } else if ('deviceBrain' in place) {
      reread = () => place.client.read();
      send = () =>
        place.client.change(request as SettingsChange<DeviceBrainSettingsList>, commit.closingPage);
    } else if ('computer' in place) {
      reread = () => place.client.read();
      send = () =>
        place.client.change(request as SettingsChange<DeviceSettingsList>, commit.closingPage);
    } else {
      let connection: Awaited<ReturnType<typeof connectBrain>>;
      try {
        connection = await connectBrain(place, commit.closingPage);
      } catch (error) {
        throw new SettingsWriteError(
          operation,
          { kind: scopeCutOf(error) === 'not-sent' ? 'superseded' : 'failed' },
          error,
        );
      }
      reread = connection.read;
      send = () => connection.change(request as SettingsChange<BrainSettingsList>);
    }
    let atSend = requireCurrent();
    const publish = async (answer: SettingsSnapshot) => {
      const current = requireCurrent();
      if (
        current.dataUpdateCount === atSend.dataUpdateCount &&
        current.errorUpdateCount === atSend.errorUpdateCount &&
        current.fetchStatus === 'idle'
      ) {
        queries.setQueryData(track.resource, answer);
      } else {
        void queries.cancelQueries(filter);
        const atSettle = requireCurrent().dataUpdateCount;
        let receivedAnswer = false;
        const unsubscribe = cache.subscribe((event) => {
          if (
            event.query === read &&
            event.type === 'updated' &&
            event.action.type === 'success' &&
            read.state.data?.cloudUnreachable === undefined
          )
            receivedAnswer = true;
        });
        try {
          const fresh = await reread().catch(() => undefined);
          const latest = requireCurrent();
          if (
            (fresh === undefined || fresh.cloudUnreachable !== undefined) &&
            answer.cloudUnreachable === undefined &&
            latest.dataUpdateCount === atSend.dataUpdateCount
          )
            queries.setQueryData(track.resource, answer);
          else if (
            fresh !== undefined &&
            (latest.dataUpdateCount === atSettle ||
              (!receivedAnswer && fresh.cloudUnreachable === undefined))
          )
            queries.setQueryData(track.resource, fresh);
        } finally {
          unsubscribe();
        }
      }
      return answer;
    };
    let answer: SettingsSnapshot;
    try {
      answer = await send();
    } catch (error) {
      requireCurrent(error);
      if (error instanceof SettingsChangeNotSaved) {
        await publish(error.answer);
        throw new SettingsWriteError(operation, { kind: 'failed' }, error);
      }
      if (scopeCutOf(error) === 'not-sent')
        throw new SettingsWriteError(operation, { kind: 'superseded' }, error);
      if (error instanceof PersonalSettingsSignedOut) {
        if (error.rereadSession)
          await readAgain(queries, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' });
        throw new SettingsWriteError(operation, { kind: 'superseded' }, error);
      }
      const failure = classifySettingsChangeFailure(error, {});
      if (failure.kind !== 'unanswered') throw new SettingsWriteError(operation, failure, error);
      await queries.cancelQueries(filter);
      atSend = requireCurrent();
      try {
        answer = await reread();
      } catch (readError) {
        requireCurrent(readError);
        const readFailure = classifySettingsChangeFailure(readError, {});
        if (readFailure.kind === 'superseded')
          throw new SettingsWriteError(operation, readFailure, readError);
        throw new SettingsWriteError(operation, failure, error);
      }
      await publish(answer);
      if (settingsCommitVerdict(track, commit.leaves, answer) !== 'saved')
        throw new SettingsWriteError(operation, failure, error);
      return answer;
    }
    return await publish(answer);
  } catch (error) {
    if (!(error instanceof SettingsWriteError)) throw error;
    throw new SettingsWriteError(error.operation, error.failure, error.cause, {
      leaves: commit.leaves,
      readVersion: queries.getQueryState(track.resource)?.dataUpdateCount,
    });
  }
}

const SETTING_WRITES = {
  brain: { operation: 'brains.settings.update', mutation: 'ok-brain-settings-change' },
  account: { operation: 'me.settings.update', mutation: 'personal-settings-change' },
  deviceBrain: {
    operation: 'device.brains.settings.update',
    mutation: 'device-brain-settings-change',
  },
  device: { operation: 'device.settings.update', mutation: 'device-settings-change' },
} as const;

export function settingWriteRun(
  places: SettingsPlaces,
  name: SettingName,
): SettingsWriteRun<NamedSettingsChange, SettingsSnapshot> {
  const per = settingPer(name);
  const place = places[per] ?? null;
  const key = place === null ? [] : settingsPlaceKey(place);
  const { operation, mutation } = SETTING_WRITES[per];
  const track: SettingsWriteTrack<SettingsSnapshot> = {
    resource: settingPlaceRead(places, name).options.queryKey,
    mutationKey: [mutation, ...key],
    settingOf: storedChoice,
    observesSetting: (reading, path) =>
      reading.cloudUnreachable === undefined && observesStoredChoice(reading, path),
  };
  return {
    operation,
    identity: [operation, ...key],
    noticeIdentity: [name],
    track,
    leaves: (change) => [
      ...Object.entries(change.set ?? {}).map(([path, value]) => ({ path, value })),
      ...(change.reset ?? []).map((path) => ({ path, value: undefined })),
    ],
    options: (report) => ({
      mutationKey: track.mutationKey,
      scope: { id: hashKey(track.resource) },
      networkMode: 'offlineFirst',
      retry: false,
      meta: {
        failureReads: (error) =>
          error instanceof SettingsWriteError && error.failure.kind !== 'superseded'
            ? [track.resource]
            : [],
        reportFailure: (error) => {
          if (error instanceof SettingsWriteError) report.failure?.(error);
        },
      },
      onSuccess: (_answer, commit) => {
        if (place !== null && 'person' in place && place.client.host === 'web')
          publishAccountSettings();
        report.saved?.(commit);
      },
      mutationFn: async (commit, { client }) => {
        if (place === null) throw new SettingsWriteError(operation, { kind: 'superseded' });
        return changeSettings(client, track, operation, place, commit);
      },
    }),
  };
}
