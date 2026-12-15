import type * as z from 'zod';
import type { PrincipalIdentitySchema } from '../schemas/api/index.ts';

export type Principal = z.input<typeof PrincipalIdentitySchema>;
