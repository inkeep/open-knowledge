import { expectTypeOf } from 'vitest';
import type { SettingsReadOnlyRowProps } from './settings-action-row';

expectTypeOf<{ entry: 'profile.email'; children: string }>().toExtend<SettingsReadOnlyRowProps>();
expectTypeOf<{
  entry: null;
  label: string;
  children: string;
}>().toExtend<SettingsReadOnlyRowProps>();
expectTypeOf<{
  entry: 'profile.email';
  label: string;
  children: string;
}>().not.toExtend<SettingsReadOnlyRowProps>();
expectTypeOf<{ entry: null; children: string }>().not.toExtend<SettingsReadOnlyRowProps>();
