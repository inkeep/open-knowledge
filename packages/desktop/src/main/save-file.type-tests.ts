import type { SaveFileRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { expectTypeOf } from 'vitest';
import type { SaveFileSchemaInput } from './save-file.ts';

type WritableShape<T> = { -readonly [Key in keyof T]: WritableShape<T[Key]> };

expectTypeOf<WritableShape<SaveFileSchemaInput>>().toEqualTypeOf<WritableShape<SaveFileRequest>>();
