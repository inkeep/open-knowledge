import { expectTypeOf } from 'vitest';
import type { SettingsWritePlace } from '@/lib/data/settings-write-notice';
import { useSetting, useSettingsChange, useSettingValue } from './use-setting';

declare const notice: SettingsWritePlace;
declare const uncertain: 'editor.wordWrap' | 'validation.links';

declare const booleanName: 'editor.wordWrap' | 'editor.previewTabs';

export function useSettingTypes() {
  expectTypeOf(useSettingValue('validation.links')).toEqualTypeOf<'off' | 'on'>();
  expectTypeOf(useSettingValue('editor.wordWrap')).toEqualTypeOf<boolean>();
  expectTypeOf(useSettingValue('slides.enabled')).toEqualTypeOf<boolean>();
  expectTypeOf(useSettingValue('files.nameOrder')).toEqualTypeOf<
    'default' | 'upper' | 'lower' | 'unicode'
  >();
  const files = useSettingsChange('files.sortOrder', notice);
  files.commit({ set: { 'files.sortOrder': 'mixed', 'files.sortReverse': true } });
  // @ts-expect-error -- A device choice and a choice for one brain on this device have different destinations.
  files.commit({ set: { 'files.sortReverse': true, 'slides.enabled': true } });
  const slides = useSetting('slides.enabled', notice);
  expectTypeOf(slides.value).toEqualTypeOf<boolean>();
  slides.set(true);
  expectTypeOf(useSetting('content.attachmentFolderPath').value).toEqualTypeOf<string>();
  // @ts-expect-error -- A read-only handle cannot change a setting.
  useSetting('editor.wordWrap').set(false);
  // @ts-expect-error -- A link level is invalid if the name is word wrap.
  useSetting(uncertain, notice).set('off');
  useSetting(booleanName, notice).set(false);
  const wrap = useSetting('editor.wordWrap', notice);
  wrap.set(false);
  // @ts-expect-error -- Word wrap accepts a boolean.
  wrap.set('off');
  // @ts-expect-error -- Only declared setting names can be read.
  useSettingValue('editor.unknown');
  // @ts-expect-error -- Only declared setting names have a handle.
  useSetting('editor.unknown');
  const themes = useSettingsChange('appearance.colorThemeLight', notice);
  themes.commit({ reset: ['appearance.colorThemeLight', 'appearance.colorThemeDark'] });
  // @ts-expect-error -- An atomic reset cannot span an account and a brain.
  themes.commit({ reset: ['appearance.colorThemeLight', 'validation.links'] });
  const mixed = { set: { 'editor.wordWrap': false, 'validation.links': 'off' } } as const;
  // @ts-expect-error -- Passing a variable cannot combine names from different places.
  themes.commit(mixed);
  // @ts-expect-error -- A setting from another place cannot join a reset.
  themes.commit({ set: { 'editor.previewTabs': true }, reset: ['validation.links'] });
  const unresolved = useSettingsChange(uncertain, notice);
  // @ts-expect-error -- The batch's destination is ambiguous until its anchor is narrowed.
  unresolved.commit({ set: { 'editor.wordWrap': true } });
}
