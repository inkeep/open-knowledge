import { expectTypeOf } from 'vitest';
import type { RecoveredPublication } from './materializer.ts';
import type { PublicationHoldReason, PublicationRecord, PublishedFile } from './publication.ts';

expectTypeOf<
  Extract<PublicationRecord, { phase: 'held' }>['holdReason']
>().toEqualTypeOf<PublicationHoldReason>();
expectTypeOf<
  Extract<RecoveredPublication, { state: 'published' }>['file']
>().toEqualTypeOf<PublishedFile>();
expectTypeOf<
  Extract<RecoveredPublication, { state: 'restored' }>['file']
>().toEqualTypeOf<PublishedFile>();
expectTypeOf<
  Extract<RecoveredPublication, { state: 'untouched' }>['file']
>().toEqualTypeOf<PublishedFile | null>();
