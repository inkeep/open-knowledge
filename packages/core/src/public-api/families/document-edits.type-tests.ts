import { expectTypeOf } from 'vitest';
import type { FrontmatterValue } from '../../frontmatter/schema.ts';
import type { PublicApiInputs } from '../client.ts';

type PatchFrontmatterInput =
  PublicApiInputs['brains']['documents']['content']['frontmatter']['patch'];
type SetField = NonNullable<PatchFrontmatterInput['set']>;
type RemoveField = NonNullable<PatchFrontmatterInput['remove']>;
type ListChangesField = NonNullable<PatchFrontmatterInput['listChanges']>;

expectTypeOf<SetField>().toExtend<Record<string, FrontmatterValue>>();
expectTypeOf<{ readonly tag: null }>().not.toExtend<SetField>();
expectTypeOf<{ readonly tag: undefined }>().not.toExtend<SetField>();
expectTypeOf<{ readonly tag: symbol }>().not.toExtend<SetField>();
expectTypeOf<RemoveField>().toEqualTypeOf<string[]>();
expectTypeOf<ListChangesField>().toExtend<
  Record<string, { readonly add?: string[]; readonly remove?: string[] }>
>();
expectTypeOf<{ readonly tags: { readonly add: number[] } }>().not.toExtend<ListChangesField>();
