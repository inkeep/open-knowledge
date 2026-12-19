import { can } from '@inkeep/openknowledge-core/public-api';
import type { SettingReading, UnreadableSettings } from '@inkeep/openknowledge-core/settings';
import {
  matchMutation,
  notifyManager,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';
import { latestPendingLeaf, type SettingsWriteFailure } from '@/lib/data/settings-write';
import type { SettingsWritePlace } from '@/lib/data/settings-write-notice';
import {
  type SettingsCommitHandlers,
  type SettingsWriteState,
  useSettingsWriteRun,
} from '@/lib/data/use-settings-write';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import {
  entryWithPendingChoice,
  type NamedSettingsChange,
  namedSettingEntry,
  namedUnrecognizedEntry,
  type SettingName,
  type SettingPer,
  type SettingsChangeFor,
  type SettingValue,
  settingDefault,
  settingPer,
  type WritableSettingValue,
} from './setting-names';
import {
  type SettingReadState,
  SettingsChangeNotSaved,
  type SettingsSnapshot,
  settingPlaceRead,
  settingWriteRun,
} from './setting-place';
import { useSettingsPlaces } from './settings-root';

export type { SettingReadState } from './setting-place';

function useNamedRead<N extends SettingName>(name: N) {
  const places = useSettingsPlaces();
  const settingUp = usePresentedPendingBrain() !== null;
  const place = settingPlaceRead(places, name, settingUp);
  const read = useQuery(place.options);
  const health = place.health(read);
  const queries = useQueryClient();
  const run = settingWriteRun(places, name);
  const mutations = queries.getMutationCache();
  const pending = useSyncExternalStore(
    (notify) => {
      const changed = notifyManager.batchCalls(notify);
      return mutations.subscribe(({ mutation }) => {
        if (
          mutation !== undefined &&
          matchMutation({ mutationKey: run.track.mutationKey, exact: true }, mutation)
        )
          changed();
      });
    },
    () => latestPendingLeaf(queries, run.track, name),
  );
  const answeredEntry = namedSettingEntry(read.data, name);
  const unrecognized =
    answeredEntry === undefined ? namedUnrecognizedEntry(read.data, name) : undefined;
  const served = answeredEntry ?? unrecognized;
  const entry = entryWithPendingChoice(read.data, name, pending);
  const state: SettingReadState =
    read.data !== undefined && served === undefined ? 'not-served' : health.state;
  return {
    run,
    entry,
    answeredEntry,
    unrecognized,
    placeAnswered: read.data !== undefined,
    readFailed: read.isError,
    state,
    value: entry?.value ?? settingDefault(name),
    writing: pending !== undefined,
    source: entry?.source ?? 'default',
    canChange:
      health.availability === 'ready' && served !== undefined && can(served.capabilities, 'change'),
    readHeld: () =>
      namedSettingEntry(queries.getQueryData<SettingsSnapshot>(place.options.queryKey), name),
  };
}

export function useSettingValue<N extends SettingName>(name: N): SettingValue<N> {
  return useNamedRead(name).value;
}

type ChangeHandlers = SettingsCommitHandlers<void>;

function withoutReading(
  handlers: ChangeHandlers | undefined,
): SettingsCommitHandlers<SettingsSnapshot> | undefined {
  if (handlers === undefined) return undefined;
  const { onSaved, ...options } = handlers;
  return onSaved === undefined ? options : { ...options, onSaved: () => onSaved() };
}

export function useSettingsChange<N extends SettingName>(
  name: N,
  notice: SettingsWritePlace,
): SettingsWriteState<SettingsChangeFor<N>, void> {
  const places = useSettingsPlaces();
  const write = useSettingsWriteRun(settingWriteRun(places, name), notice);
  return {
    ...write,
    commit: (change, handlers) =>
      places[settingPer(name)] != null && write.commit(change, withoutReading(handlers)),
  };
}

type NamedChangeHandlers<N extends SettingName> = ChangeHandlers & {
  readonly onApplied?: (entry: SettingReading<SettingValue<N>>, saved: boolean) => void;
};

function namedChangeHandlers<N extends SettingName>(
  name: N,
  handlers?: NamedChangeHandlers<N>,
): SettingsCommitHandlers<SettingsSnapshot> | undefined {
  if (!handlers?.onApplied) return withoutReading(handlers);
  const { onApplied, onSaved, onFailed, ...options } = handlers;
  return {
    ...options,
    onSaved: (answer) => {
      const entry = namedSettingEntry(answer, name);
      if (entry) onApplied(entry, true);
      onSaved?.();
    },
    onFailed: (error) => {
      const entry =
        error.cause instanceof SettingsChangeNotSaved &&
        namedSettingEntry(error.cause.answer, name);
      if (entry) onApplied(entry, false);
      else onFailed?.(error);
    },
  };
}

type SettingRead<N extends SettingName> = Omit<ReturnType<typeof useNamedRead<N>>, 'run'>;
type SettingControl<N extends SettingName> = SettingRead<N> &
  Omit<SettingsWriteState<never, void>, 'commit'> & {
    readonly set: (value: WritableSettingValue<N>, handlers?: NamedChangeHandlers<N>) => boolean;
    readonly reset: (handlers?: NamedChangeHandlers<N>) => boolean;
  };

const NOT_CHANGEABLE = { kind: 'refused' } as const satisfies SettingsWriteFailure;

export function useSetting<N extends SettingName>(name: N): SettingRead<N>;
export function useSetting<N extends SettingName>(
  name: N,
  notice: SettingsWritePlace,
): SettingControl<N>;
export function useSetting<N extends SettingName>(name: N, notice?: SettingsWritePlace) {
  const { run, ...reading } = useNamedRead(name);
  const { commit, ...feedback } = useSettingsWriteRun(
    run,
    notice,
    reading.canChange ? undefined : NOT_CHANGEABLE,
  );
  if (notice === undefined) return reading;
  return {
    ...reading,
    ...feedback,
    status:
      reading.answeredEntry?.problem !== undefined &&
      feedback.failure?.kind === 'declined' &&
      feedback.failure.refusal.reason === 'settings_unreadable'
        ? 'idle'
        : feedback.status,
    set: (value: WritableSettingValue<N>, handlers?: NamedChangeHandlers<N>) =>
      commit(
        { set: { [name]: value } } as NamedSettingsChange,
        namedChangeHandlers(name, handlers),
      ),
    reset: (handlers?: NamedChangeHandlers<N>) =>
      commit({ reset: [name] } as NamedSettingsChange, namedChangeHandlers(name, handlers)),
  };
}

export function useSettingsRead(names: readonly SettingName[]) {
  const places = useSettingsPlaces();
  const settingUp = usePresentedPendingBrain() !== null;
  const resources = new Map<SettingPer, SettingName>();
  for (const name of names) {
    const per = settingPer(name);
    if (places[per] != null) resources.set(per, name);
  }
  const selected = [...resources].map(([per, name]) => ({
    per,
    ...settingPlaceRead(places, name, settingUp),
  }));
  const reads = useQueries({
    queries: selected.map(({ options }) => options),
  });
  const unreadable: Array<UnreadableSettings & { readonly per: SettingPer }> = [];
  const failed: typeof reads = [];
  let ready = reads.length > 0;
  for (const [index, read] of reads.entries()) {
    const place = selected[index];
    const { availability } = place.health(read);
    if (availability !== 'ready') ready = false;
    if (availability === 'failed') failed.push(read);
    const problem = read.data?.unreadable;
    if (problem !== undefined) unreadable.push({ ...problem, per: place.per });
  }
  return {
    ready,
    failed: failed.length > 0,
    unreadable,
    retry: async () => {
      await Promise.all(failed.map((read) => read.refetch()));
    },
  };
}
