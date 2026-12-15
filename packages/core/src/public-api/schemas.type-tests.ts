import { expectTypeOf } from 'vitest';
import type * as z from 'zod';
import type { PublicApiInputs } from './client.ts';
import type { booleanQuery, NonnegativeIntegerQuerySchema } from './schemas.ts';

expectTypeOf<z.input<typeof booleanQuery>>().toEqualTypeOf<boolean>();
expectTypeOf<z.output<typeof booleanQuery>>().toEqualTypeOf<boolean>();

expectTypeOf<PublicApiInputs['workspaces']['list']['limit']>().toEqualTypeOf<
  string | number | undefined
>();
expectTypeOf<z.input<typeof NonnegativeIntegerQuerySchema>>().toEqualTypeOf<string | number>();
