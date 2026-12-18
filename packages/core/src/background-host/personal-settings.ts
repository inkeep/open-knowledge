import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import {
  readSettingsFileSync,
  type SettingsFile,
  type SettingsFileDescription,
  settingsFile,
} from '../settings/brain-file.ts';
import type { SettingValue, SettingValues } from '../settings/entry.ts';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingName,
  type AccountSettingsList,
  DEVICE_SETTINGS,
  type DeviceSettingName,
  type DeviceSettingsList,
  type SETTINGS,
} from '../settings/list.ts';
import { readCloudAccountRows } from '../settings/public-readings.ts';
import { settingsAnswerFromStore } from '../settings/service.ts';
import { readSettingsAnswer, type SettingsReading } from '../settings/wire.ts';
import {
  type LocalSettingsThemeResource,
  SavedThemeRecordReader,
} from '../theme/settings-themes.ts';
import { boundedErrnoCode } from '../util/cause-code.ts';
import type { BackgroundHostPaths } from './paths.ts';

const THIS_COMPUTERS_SETTINGS_FILENAME = 'settings.yml';

const THIS_COMPUTERS_SETTINGS_DESCRIBED_AS = 'personal settings file';

const ACCOUNT_SETTINGS_COPY_FILENAME = 'account-settings.json';

export function readSavedThemeRecord(record: unknown): LocalSettingsThemeResource | undefined {
  const read = SavedThemeRecordReader.safeParse(record);
  return read.success ? read.data : undefined;
}

export interface AccountSettingsReading extends SettingsReading<AccountSettingsList> {
  readonly savedThemesInUse?: readonly LocalSettingsThemeResource[];
}

export function readAccountSettingsAnswer(answer: unknown): AccountSettingsReading | undefined {
  const reading = readCloudAccountRows(ACCOUNT_SETTINGS, answer);
  return reading === undefined ? undefined : withSavedThemes(reading, answer);
}

function withSavedThemes(
  reading: SettingsReading<AccountSettingsList>,
  answer: unknown,
): AccountSettingsReading {
  const inUse =
    typeof answer === 'object' && answer !== null && 'savedThemesInUse' in answer
      ? answer.savedThemesInUse
      : undefined;
  if (!Array.isArray(inUse)) return reading;
  const savedThemesInUse = inUse.flatMap((record: unknown) => readSavedThemeRecord(record) ?? []);
  return { ...reading, savedThemesInUse };
}

function thisComputersSettingsDescription(paths: BackgroundHostPaths): SettingsFileDescription {
  return {
    path: join(paths.stateRoot, THIS_COMPUTERS_SETTINGS_FILENAME),
    describedAs: THIS_COMPUTERS_SETTINGS_DESCRIBED_AS,
  };
}

export function thisComputersSettingsFile(paths: BackgroundHostPaths): SettingsFile {
  return settingsFile(thisComputersSettingsDescription(paths));
}

export function accountSettingsCopyPath(paths: BackgroundHostPaths): string {
  return join(paths.dataDir, ACCOUNT_SETTINGS_COPY_FILENAME);
}

export const AccountSettingsCopySchema = z.object({
  accountId: z.string().min(1),
  readAt: z.iso.datetime(),
  answer: z.unknown(),
});

export type AccountSettingsCopy = z.infer<typeof AccountSettingsCopySchema>;

export type AccountSettingsCopyRead =
  | { readonly kind: 'absent' }
  | { readonly kind: 'unusable'; readonly accountId?: string }
  | {
      readonly kind: 'copy';
      readonly accountId: string;
      readonly readAt: string;
      readonly reading: AccountSettingsReading;
    };

function decodedCopy(text: string): AccountSettingsCopyRead {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unusable' };
  }
  const copy = AccountSettingsCopySchema.safeParse(parsed);
  if (!copy.success) return { kind: 'unusable' };
  const reading = readAccountSettingsAnswer(copy.data.answer);
  if (reading === undefined) return { kind: 'unusable', accountId: copy.data.accountId };
  return {
    kind: 'copy',
    accountId: copy.data.accountId,
    readAt: copy.data.readAt,
    reading,
  };
}

function copyThatCannotBeRead(error: unknown): AccountSettingsCopyRead {
  return boundedErrnoCode(error) === 'ENOENT' ? { kind: 'absent' } : { kind: 'unusable' };
}

export async function readAccountSettingsCopy(
  paths: BackgroundHostPaths,
): Promise<AccountSettingsCopyRead> {
  let text: string;
  try {
    text = await readFile(accountSettingsCopyPath(paths), 'utf8');
  } catch (error) {
    return copyThatCannotBeRead(error);
  }
  return decodedCopy(text);
}

function readAccountSettingsCopySync(paths: BackgroundHostPaths): AccountSettingsCopyRead {
  let text: string;
  try {
    text = readFileSync(accountSettingsCopyPath(paths), 'utf8');
  } catch (error) {
    return copyThatCannotBeRead(error);
  }
  return decodedCopy(text);
}

type StartupName = AccountSettingName | DeviceSettingName;

type ContainsName<
  Names extends readonly StartupName[],
  N extends StartupName,
> = Names extends readonly [infer First, ...infer Rest extends readonly StartupName[]]
  ? [First] extends [N]
    ? true
    : ContainsName<Rest, N>
  : false;

type StartupValues<Names extends readonly StartupName[]> = Readonly<
  Partial<Pick<SettingValues<typeof SETTINGS>, Names[number]>> & {
    [N in Names[number] as ContainsName<Names, N> extends true ? N : never]: SettingValue<
      typeof SETTINGS,
      N
    >;
  }
>;

export interface SettingsAtStart<Names extends readonly StartupName[]> {
  readonly problems: readonly string[];
  readonly values: StartupValues<Names>;
  readonly account: SettingsReading<AccountSettingsList>;
  readonly device: SettingsReading<DeviceSettingsList>;
}

export function readSettingsAtStart<const Names extends readonly StartupName[]>(
  paths: BackgroundHostPaths,
  names: Names,
): SettingsAtStart<Names> {
  const accountEntries = ACCOUNT_SETTINGS.filter((entry) => names.includes(entry.name));
  const deviceEntries = DEVICE_SETTINGS.filter((entry) => names.includes(entry.name));
  const copy = accountEntries.length > 0 ? readAccountSettingsCopySync(paths) : undefined;
  const fromFile = copy?.kind === 'copy' ? deviceEntries : [...deviceEntries, ...accountEntries];
  const stored =
    fromFile.length > 0
      ? readSettingsFileSync(
          thisComputersSettingsDescription(paths),
          fromFile.map((entry) => entry.name),
        )
      : { kind: 'stored' as const, values: {} };
  const access = { canChange: true };
  const account =
    copy?.kind === 'copy'
      ? readSettingsAnswer(accountEntries, copy.reading)
      : settingsAnswerFromStore(accountEntries, stored, access);
  const device = settingsAnswerFromStore(deviceEntries, stored, access);
  const values = Object.fromEntries([
    ...accountEntries.map((entry) => [
      entry.name,
      account.settings[entry.name]?.value ?? entry.default,
    ]),
    ...deviceEntries.map((entry) => [entry.name, device.settings[entry.name].value]),
  ]) as SettingsAtStart<Names>['values'];
  const readings = { ...account.settings, ...device.settings };
  const problems = new Set<string>();
  for (const entry of [...accountEntries, ...deviceEntries]) {
    const isCopy = copy?.kind === 'copy' && entry.per[0] === 'account';
    const unreadable = isCopy
      ? account.unreadable
      : stored.kind === 'unreadable'
        ? stored.unreadable
        : undefined;
    if (unreadable) {
      problems.add(unreadable.message);
      continue;
    }
    const source = readings[entry.name]?.source;
    if (source === 'unusable' || source === 'misplaced') {
      const file = isCopy
        ? accountSettingsCopyPath(paths)
        : thisComputersSettingsDescription(paths).path;
      const reason =
        source === 'misplaced'
          ? 'is written as one dotted key instead of nested settings'
          : !isCopy && stored.kind === 'stored' && stored.unusable?.includes(entry.name)
            ? 'has a value where its settings group belongs'
            : 'has an invalid value';
      problems.add(`${file}: ${entry.name} ${reason}`);
    }
  }
  return { values, account, device, problems: [...problems] };
}
