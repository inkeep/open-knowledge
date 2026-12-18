import type * as z from 'zod';
import {
  ACCOUNT_SETTINGS,
  type AccountSettingsList,
  BRAIN_SETTINGS,
  type BrainSettingsList,
} from '../settings/list.ts';
import type { DatabaseSettingsAnswer } from '../settings/service.ts';
import type { KnownSettingSource, SettingReading, SettingsAnswer } from '../settings/wire.ts';
import { type BrainSettingAccess, brainSettingCapabilities } from './capabilities.ts';
import type { AccountSettingsAnswerSchema } from './families/account-settings.ts';
import type { BrainSettingsAnswerSchema } from './families/settings.ts';

type BrainAnswer = SettingsAnswer<BrainSettingsList, KnownSettingSource>;

function brainRow(
  { value, source, changeBlocked }: SettingReading<unknown, KnownSettingSource>,
  access: BrainSettingAccess,
) {
  const capabilities = brainSettingCapabilities({
    ...access,
    settingBlocked: changeBlocked !== null,
  });
  return {
    value,
    source,
    capabilities,
    ...(changeBlocked === null ? {} : { problem: changeBlocked }),
  };
}

export function readableBrainSettings(
  answer: Pick<BrainAnswer, 'settings'>,
  access: BrainSettingAccess,
): Pick<z.input<typeof BrainSettingsAnswerSchema>, 'settings'> {
  return {
    settings: Object.fromEntries(
      BRAIN_SETTINGS.map(({ name }) => [name, brainRow(answer.settings[name], access)]),
    ),
  };
}

export function brainSettingsAnswer(
  answer: BrainAnswer,
  access: BrainSettingAccess,
): z.input<typeof BrainSettingsAnswerSchema> {
  if (answer.unreadable === undefined) return readableBrainSettings(answer, access);
  const capabilities = brainSettingCapabilities({ ...access, settingBlocked: true });
  return {
    settings: Object.fromEntries(
      BRAIN_SETTINGS.map(({ name, default: value }) => [
        name,
        { value, source: 'unreadable' as const, capabilities },
      ]),
    ),
    unreadable: answer.unreadable,
  };
}

export function accountSettingsRows(
  answer: DatabaseSettingsAnswer<AccountSettingsList>,
): z.input<typeof AccountSettingsAnswerSchema>['settings'] {
  return Object.fromEntries(
    ACCOUNT_SETTINGS.map(({ name }) => {
      const { value, source } = answer.settings[name];
      return [name, { value, source, capabilities: { change: { allowed: true, reasons: [] } } }];
    }),
  );
}
