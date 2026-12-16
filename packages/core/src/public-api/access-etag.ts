import * as z from 'zod';
import { StrongEtagSchema } from '../schemas/api/etag.ts';

export function accessEtagSchema(description: string) {
  return StrongEtagSchema.meta({ description });
}

export const AccessCurrentEtagSchema = z
  .object({
    etag: StrongEtagSchema.meta({
      description:
        'Current `etag` of the access you tried to change. Reread it and check that the change still applies before sending this `etag` as `ifMatch`.',
    }),
  })
  .meta({
    id: 'AccessCurrentEtag',
    description:
      'The access changed since you read it. Review the current access before retrying with its `etag`.',
  });

export type AccessCurrentEtag = z.infer<typeof AccessCurrentEtagSchema>;
