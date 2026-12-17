import * as z from 'zod';
import { idFormsDescription } from './resource-id-descriptions.ts';

export const BRAIN_ID_DESCRIPTION = `Brain ID. ${idFormsDescription('brain')}`;

export const BRAIN_ID_ONLY_DESCRIPTION = `Brain ID only, not an alias. ${idFormsDescription('brain')}`;

export const BrainIdSchema = z.string().min(1).max(200).meta({ description: BRAIN_ID_DESCRIPTION });

export const BrainIdOnlySchema = BrainIdSchema.meta({ description: BRAIN_ID_ONLY_DESCRIPTION });

export const BrainReferenceSchema = z
  .object({
    brainId: BrainIdSchema,
    name: z.string().meta({ description: 'Display name of the brain.' }),
  })
  .meta({ id: 'BrainReference', description: 'A brain identified by its ID and name.' });
