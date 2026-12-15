import * as z from 'zod';
import { LocalServerOriginSchema } from './local-brains.ts';

export const LoneFileSessionSchema = z.object({
  origin: LocalServerOriginSchema,
  documentName: z.string().min(1),
  fileName: z.string().min(1),
  path: z.string().min(1),
});
export type LoneFileSession = z.output<typeof LoneFileSessionSchema>;

export const LoneFileSessionResultSchema = LoneFileSessionSchema.nullable();
export type LoneFileSessionResult = z.output<typeof LoneFileSessionResultSchema>;
