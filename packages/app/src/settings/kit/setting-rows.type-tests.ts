import { expectTypeOf } from 'vitest';
import type { SettingSwitchRowProps } from './setting-rows';

type SwitchName = SettingSwitchRowProps<{ pick: boolean }>['setting'];

expectTypeOf<'editor.wordWrap'>().toExtend<SwitchName>();
expectTypeOf<'validation.links'>().not.toExtend<SwitchName>();
