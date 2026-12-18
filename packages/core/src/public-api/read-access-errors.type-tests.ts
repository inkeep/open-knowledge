import { expectTypeOf } from 'vitest';
import type { publicApiContract } from './contract.ts';
import type { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';

type Brains = typeof publicApiContract.brains;

type AccessCodes<P> = P extends { readonly '~orpc': { readonly errorMap: infer M } }
  ? keyof M & (typeof BRAIN_ACCESS_CAUSE_CODES)[number]
  : never;

type DocumentLease = 'BRAIN_ACTION_SUPERSEDED' | 'BRAIN_ACTION_STALE';

type BrainLease = DocumentLease | 'INSUFFICIENT_ROLE';

expectTypeOf<AccessCodes<Brains['documents']['get']>>().toEqualTypeOf<DocumentLease>();
expectTypeOf<AccessCodes<Brains['documents']['lookup']>>().toEqualTypeOf<DocumentLease>();
expectTypeOf<AccessCodes<Brains['documents']['content']['get']>>().toEqualTypeOf<DocumentLease>();
expectTypeOf<
  AccessCodes<Brains['documents']['content']['lookup']>
>().toEqualTypeOf<DocumentLease>();
expectTypeOf<AccessCodes<Brains['documents']['headings']['list']>>().toEqualTypeOf<DocumentLease>();
expectTypeOf<AccessCodes<Brains['links']['forward']['list']>>().toEqualTypeOf<DocumentLease>();
expectTypeOf<AccessCodes<Brains['trash']['list']>>().toEqualTypeOf<BrainLease>();
expectTypeOf<AccessCodes<Brains['skills']['list']>>().toEqualTypeOf<BrainLease>();
expectTypeOf<AccessCodes<Brains['documentShares']['list']>>().toEqualTypeOf<
  BrainLease | 'WORKSPACE_READ_ONLY'
>();
expectTypeOf<AccessCodes<Brains['comments']['list']>>().toEqualTypeOf<
  BrainLease | 'DOCUMENT_SHARE_ONLY' | 'WORKSPACE_READ_ONLY'
>();
expectTypeOf<AccessCodes<Brains['settings']['update']>>().toEqualTypeOf<
  (typeof BRAIN_ACCESS_CAUSE_CODES)[number]
>();
