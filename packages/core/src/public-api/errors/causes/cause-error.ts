import { ORPCError } from '@orpc/client';
import type * as z from 'zod';
import type { CauseDataSchema } from './define.ts';
import type { CAUSES, CauseCode, CauseData } from './index.ts';

type Causes = typeof CAUSES;

type CauseErrorOptions<Code extends CauseCode> = {
  readonly message?: string;
  readonly cause?: unknown;
} & (Causes[Code]['data'] extends z.ZodObject
  ? { readonly data: z.input<Causes[Code]['data']> }
  : Causes[Code]['data'] extends CauseDataSchema
    ? { readonly data?: z.input<Causes[Code]['data']> }
    : { readonly data?: undefined });

export function causeError<const Code extends CauseCode>(
  code: Code,
  options: CauseErrorOptions<Code>,
): ORPCError<Code, CauseData<Code>> {
  return new ORPCError(
    code,
    options as { message?: string; cause?: unknown; data: CauseData<Code> },
  );
}
