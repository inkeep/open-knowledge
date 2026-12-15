import * as z from 'zod';

export function carryingMeta<T extends z.ZodType>(from: z.ZodType, to: T): T {
  const metadata = z.globalRegistry.get(from);
  return metadata === undefined ? to : to.meta(metadata);
}
