import { expectTypeOf } from 'vitest';
import type { BRAIN_SCREEN_PLACEHOLDERS } from './brain-screen-sections';
import type { BRAIN_SCREEN_SECTIONS } from './SettingsPages';
import type { BrainScreenSectionId } from './settings-sections';

expectTypeOf<keyof typeof BRAIN_SCREEN_SECTIONS>().toEqualTypeOf<BrainScreenSectionId>();
expectTypeOf<keyof typeof BRAIN_SCREEN_PLACEHOLDERS>().toEqualTypeOf<BrainScreenSectionId>();
