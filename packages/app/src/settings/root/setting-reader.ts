import type { SettingReading } from '@inkeep/openknowledge-core/settings';
import type { ShownBrain } from '@/lib/brain-scope';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import { queryClient } from '@/lib/data/query-client';
import { accountRoot, DEVICE_ROOT, SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { latestPendingLeaf } from '@/lib/data/settings-write';
import { hasAccountSessionEnded } from '@/lib/page-account';
import { brainSettingsKey, readBrainSettings } from './brain-settings';
import { cloudBrainSettingsPlace } from './cloud-brain-settings-place';
import { DEVICE_SETTINGS_KEY } from './device-settings';
import { folderBrainSettingsPlace } from './folder-brain-settings-place';
import {
  entryWithPendingChoice,
  type NamedSettingsReading,
  namedSettingEntry,
  type SettingName,
  type SettingValue,
  settingDefault,
  settingPer,
} from './setting-names';
import { settingWriteRun } from './setting-place';
import { connectSettingsPlace, deviceBrainSettingsKey } from './settings-root';

function mountedPersonalRead() {
  const session = queryClient.getQueryData<SessionAnswer>(SIGNED_IN_SESSION_KEY);
  const ended = hasAccountSessionEnded();
  if (session === undefined && !ended) return null;
  const root =
    !ended && session?.status === 'signed-in' ? accountRoot(session.account) : DEVICE_ROOT;
  return queryClient.getQueryCache().find<NamedSettingsReading>({
    queryKey: [root],
    exact: false,
    type: 'active',
    predicate: (query) => query.meta?.personalSettingsPlace != null,
  });
}

export function heldSettingEntry<N extends SettingName>(
  name: N,
  subject: ShownBrain | null,
): SettingReading<SettingValue<N>> | undefined {
  switch (settingPer(name)) {
    case 'brain': {
      if (subject === null || subject.kind === 'lone-file') return undefined;
      const key = brainSettingsKey(
        subject.kind === 'cloud'
          ? { brain: subject.brain, accountId: subject.brain.account.accountId }
          : { brain: subject.brain },
      );
      return namedSettingEntry(queryClient.getQueryData<NamedSettingsReading>(key), name);
    }
    case 'deviceBrain':
      if (subject === null || subject.kind === 'lone-file') return undefined;
      return namedSettingEntry(
        queryClient.getQueryData<NamedSettingsReading>(deviceBrainSettingsKey(subject.brain)),
        name,
      );
    case 'account': {
      const read = mountedPersonalRead();
      const place = read?.meta?.personalSettingsPlace;
      const pending =
        place == null
          ? undefined
          : latestPendingLeaf(
              queryClient,
              settingWriteRun(
                { brain: null, account: place, device: null, deviceBrain: null },
                name,
              ).track,
              name,
            );
      return entryWithPendingChoice(read?.state.data, name, pending);
    }
    case 'device':
      return namedSettingEntry(
        queryClient.getQueryData<NamedSettingsReading>(DEVICE_SETTINGS_KEY),
        name,
      );
  }
}

export async function readSettingValue<N extends SettingName>(
  name: N,
  subject: ShownBrain | null,
  signal: AbortSignal,
): Promise<SettingValue<N>> {
  signal.throwIfAborted();
  let reading: NamedSettingsReading | undefined;
  switch (settingPer(name)) {
    case 'brain': {
      if (subject?.kind === 'cloud' || subject?.kind === 'local') {
        const place =
          subject.kind === 'cloud'
            ? cloudBrainSettingsPlace(subject.brain)
            : folderBrainSettingsPlace(subject.brain);
        reading = await readBrainSettings(await connectSettingsPlace(place), signal);
      }
      break;
    }
    case 'deviceBrain':
      if (subject !== null && subject.kind !== 'lone-file')
        reading = await queryClient
          .getQueryCache()
          .find({
            queryKey: deviceBrainSettingsKey(subject.brain),
            exact: true,
            type: 'active',
          })
          ?.meta?.deviceBrainSettingsPlace?.client.read(signal);
      break;
    case 'account':
      reading = await mountedPersonalRead()?.meta?.personalSettingsPlace?.client.read(signal);
      break;
    case 'device':
      reading = await queryClient
        .getQueryCache()
        .find({
          queryKey: DEVICE_SETTINGS_KEY,
          exact: true,
          type: 'active',
        })
        ?.meta?.deviceSettingsPlace?.client.read(signal);
      break;
  }
  if (reading === undefined) throw new Error(`No place in this window serves ${name}.`);
  return namedSettingEntry(reading, name)?.value ?? settingDefault(name);
}
