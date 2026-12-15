import { expectTypeOf } from 'vitest';
import * as z from 'zod';
import { defineSetting, type SettingName, type SettingValue } from './entry.ts';
import type {
  AccountSettingName,
  AccountSettingValue,
  BrainSettingName,
  BrainSettingValue,
  DeviceBrainSettingName,
  DeviceSettingName,
} from './list.ts';
import { SETTINGS, settingsKeptPer } from './list.ts';

expectTypeOf<AccountSettingName>().toEqualTypeOf<
  | 'appearance.theme'
  | 'appearance.language'
  | 'appearance.colorThemeLight'
  | 'appearance.colorThemeDark'
  | 'editor.wordWrap'
  | 'editor.previewTabs'
  | 'agents.newChats'
  | 'emails.subscribedToMarketing'
>();
expectTypeOf<BrainSettingName>().toEqualTypeOf<
  'validation.links' | 'content.attachmentFolderPath'
>();

expectTypeOf<AccountSettingValue<'appearance.theme'>>().toEqualTypeOf<
  'light' | 'dark' | 'system'
>();
expectTypeOf<AccountSettingValue<'appearance.language'>>().toExtend<string>();
expectTypeOf<'system'>().toExtend<AccountSettingValue<'appearance.language'>>();
expectTypeOf<'sepia'>().not.toExtend<AccountSettingValue<'appearance.language'>>();
expectTypeOf<AccountSettingValue<'appearance.colorThemeLight'>>().toEqualTypeOf<string>();
expectTypeOf<AccountSettingValue<'appearance.colorThemeDark'>>().toEqualTypeOf<string>();
expectTypeOf<AccountSettingValue<'editor.wordWrap'>>().toEqualTypeOf<boolean>();
expectTypeOf<AccountSettingValue<'editor.previewTabs'>>().toEqualTypeOf<boolean>();
expectTypeOf<BrainSettingValue<'validation.links'>>().toEqualTypeOf<'off' | 'on'>();

const deviceEntry = defineSetting({
  name: 'example.enabled',
  per: ['device'],
  schema: z.boolean(),
  default: true,
  description: 'Whether the example is enabled.',
});
const deviceBrainEntry = defineSetting({
  name: 'example.layout',
  per: ['device', 'brain'],
  schema: z.string(),
  default: 'compact',
  description: 'The layout on this device for this brain.',
});
const entries = [...SETTINGS, deviceEntry, deviceBrainEntry] as const;
const deviceBrain = settingsKeptPer(entries, ['device', 'brain'] as const);
const device = settingsKeptPer(entries, ['device'] as const);
const brain = settingsKeptPer(entries, ['brain'] as const);
const account = settingsKeptPer(entries, ['account'] as const);

expectTypeOf<SettingName<typeof device>>().toEqualTypeOf<DeviceSettingName | 'example.enabled'>();
expectTypeOf<SettingValue<typeof device, 'example.enabled'>>().toEqualTypeOf<boolean>();
expectTypeOf<SettingName<typeof brain>>().toEqualTypeOf<BrainSettingName>();
expectTypeOf<SettingName<typeof account>>().toEqualTypeOf<AccountSettingName>();
expectTypeOf<SettingName<typeof deviceBrain>>().toEqualTypeOf<
  DeviceBrainSettingName | 'example.layout'
>();
expectTypeOf<SettingValue<typeof deviceBrain, 'example.layout'>>().toEqualTypeOf<string>();
