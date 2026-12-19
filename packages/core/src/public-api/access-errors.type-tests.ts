import { expectTypeOf } from 'vitest';
import type { publicApiContract } from './contract.ts';
import type { BRAIN_ACCESS_CAUSE_CODES } from './errors/causes/brain.ts';

type Brains = typeof publicApiContract.brains;

type AccessCodes<P> = P extends { readonly '~orpc': { readonly errorMap: infer M } }
  ? keyof M & (typeof BRAIN_ACCESS_CAUSE_CODES)[number]
  : never;

type DocumentLease = 'BRAIN_ACTION_SUPERSEDED' | 'BRAIN_ACTION_STALE';

type BrainLease = DocumentLease | 'INSUFFICIENT_ROLE';

type DocumentChange = BrainLease | 'DOCUMENT_SHARE_ONLY' | 'WORKSPACE_READ_ONLY';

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
expectTypeOf<AccessCodes<Brains['uploads']['get']>>().toEqualTypeOf<BrainLease>();
expectTypeOf<AccessCodes<Brains['uploads']['list']>>().toEqualTypeOf<BrainLease>();
expectTypeOf<AccessCodes<Brains['comments']['list']>>().toEqualTypeOf<DocumentChange>();

expectTypeOf<AccessCodes<Brains['documentShares']['list']>>().toEqualTypeOf<'INSUFFICIENT_ROLE'>();
expectTypeOf<AccessCodes<Brains['members']['list']>>().toEqualTypeOf<never>();
expectTypeOf<AccessCodes<Brains['leave']>>().toEqualTypeOf<never>();
expectTypeOf<AccessCodes<Brains['delete']>>().toEqualTypeOf<'INSUFFICIENT_ROLE'>();
expectTypeOf<AccessCodes<Brains['members']['add']>>().toEqualTypeOf<
  'INSUFFICIENT_ROLE' | 'WORKSPACE_READ_ONLY'
>();

expectTypeOf<AccessCodes<Brains['settings']['update']>>().toEqualTypeOf<
  BrainLease | 'WORKSPACE_READ_ONLY'
>();
expectTypeOf<AccessCodes<Brains['trash']['restore']>>().toEqualTypeOf<
  BrainLease | 'WORKSPACE_READ_ONLY'
>();
expectTypeOf<AccessCodes<Brains['documents']['create']>>().toEqualTypeOf<
  BrainLease | 'WORKSPACE_READ_ONLY' | 'STORAGE_LIMIT_REACHED'
>();
expectTypeOf<
  AccessCodes<Brains['documents']['content']['write']>
>().toEqualTypeOf<DocumentChange>();
expectTypeOf<
  AccessCodes<Brains['documents']['access']['update']>
>().toEqualTypeOf<DocumentChange>();
