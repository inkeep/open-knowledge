import { z } from 'zod';

export type ReferenceWithheld =
  | { readonly withhold: 'field' }
  | {
      readonly withhold: 'values';
      readonly values: readonly [string, ...string[]];
      readonly description: string;
    };

export const REFERENCE_WITHHELD = z.registry<ReferenceWithheld>();
