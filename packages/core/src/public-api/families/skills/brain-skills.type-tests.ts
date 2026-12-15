import { expectTypeOf } from 'vitest';
import type * as z from 'zod';
import type { PublicApiHandlerOutputs, PublicApiOutputs } from '../../client.ts';
import type { BrainSkill, BrainSkillSchema } from './brain-skills.ts';

expectTypeOf<PublicApiOutputs['brains']['skills']['get']>().toEqualTypeOf<BrainSkill>();
expectTypeOf<PublicApiHandlerOutputs['brains']['skills']['get']>().toEqualTypeOf<
  z.input<typeof BrainSkillSchema>
>();
