import type { PublicApiProcedure } from '@inkeep/openknowledge-core/public-api';
import { expectTypeOf } from 'vitest';
import type { ToolOperation } from './derive.ts';

type Accepted<T> = T extends ToolOperation ? true : false;
type Backed = { op: string; operation: PublicApiProcedure };
type McpOnly = { op: string; mcpOnly: string; effect: 'read' };
expectTypeOf<Accepted<Backed>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<McpOnly>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<Backed & McpOnly>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<Backed & { when: string; openWorld: true }>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<McpOnly & { when: string }>>().toEqualTypeOf<false>();
