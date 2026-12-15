import { expectTypeOf } from 'vitest';
import {
  createPublicApiClient,
  type PublicApiHandlerOutputs,
  type PublicApiOutputs,
} from './client.ts';
import type { ReceivedWarning } from './warnings.ts';

const validated = createPublicApiClient({
  origin: 'https://example.test',
  connection: { connectionType: 'cli' },
  validation: 'full',
});
const unchecked = createPublicApiClient({
  origin: 'https://example.test',
  connection: { connectionType: 'cli' },
  validation: 'except-outputs',
});

type DeleteOutput = PublicApiOutputs['brains']['comments']['delete'];
type DeleteHandlerOutput = PublicApiHandlerOutputs['brains']['comments']['delete'];
type ValidatedDelete = Awaited<ReturnType<typeof validated.brains.comments.delete>>;
type UncheckedDelete = Awaited<ReturnType<typeof unchecked.brains.comments.delete>>;
type ReadOutput = PublicApiOutputs['brains']['comments']['get'];
type Upload = Awaited<ReturnType<typeof validated.brains.uploads.create>>;
type UncheckedUpload = Awaited<ReturnType<typeof unchecked.brains.uploads.create>>;

expectTypeOf<DeleteOutput['warnings']>().toEqualTypeOf<ReceivedWarning[] | undefined>();
expectTypeOf<ValidatedDelete>().toEqualTypeOf<DeleteOutput>();
expectTypeOf<UncheckedDelete['warnings']>().toEqualTypeOf<ReceivedWarning[] | undefined>();
expectTypeOf<'warnings' extends keyof DeleteHandlerOutput ? true : false>().toEqualTypeOf<false>();
expectTypeOf<'warnings' extends keyof ReadOutput ? true : false>().toEqualTypeOf<false>();
expectTypeOf<Upload['warnings']>().toEqualTypeOf<ReceivedWarning[] | undefined>();
expectTypeOf<UncheckedUpload['warnings']>().toEqualTypeOf<ReceivedWarning[] | undefined>();
