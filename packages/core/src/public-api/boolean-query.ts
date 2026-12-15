import * as z from 'zod';

export const booleanQuery = z.preprocess<unknown, z.ZodBoolean, boolean>(
  (value: unknown) => (value === 'true' ? true : value === 'false' ? false : value),
  z.boolean(),
);
