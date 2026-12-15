import { expectTypeOf } from 'vitest';
import type { createMainPersonalSettings } from './personal-settings.ts';

declare const settings: ReturnType<typeof createMainPersonalSettings>;
expectTypeOf(settings.read('slides.enabled').value).toEqualTypeOf<boolean>();
settings.subscribe('editor.wordWrap', (reading) => {
  expectTypeOf(reading.value).toEqualTypeOf<boolean>();
  expectTypeOf(reading.answeredEntry?.value).toEqualTypeOf<boolean | undefined>();
});
// @ts-expect-error Brain settings belong to a brain.
settings.read('validation.links');
// @ts-expect-error The registry has no such name.
settings.subscribe('spelling.language', () => {});
