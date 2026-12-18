import { expectTypeOf } from 'vitest';
import type * as z from 'zod';
import type { deleteLocalBrain, getLocalBrain } from './brains.ts';
import type { getLocalCloudSlideSource } from './cloud-slide-source.ts';
import type { localDeviceSkillsContract } from './device-skills.ts';

type NotFoundData<Procedure> = Procedure extends {
  '~orpc': { errorMap: { NOT_FOUND: { data: infer Data extends z.ZodType } } };
}
  ? z.output<Data>
  : never;

type TypeOnly = { type: 'urn:openknowledge:error:not-found' };

expectTypeOf<TypeOnly>().toExtend<NotFoundData<typeof getLocalBrain>>();
expectTypeOf<TypeOnly>().toExtend<NotFoundData<typeof deleteLocalBrain>>();
expectTypeOf<TypeOnly>().toExtend<NotFoundData<typeof getLocalCloudSlideSource>>();
expectTypeOf<TypeOnly>().toExtend<NotFoundData<typeof localDeviceSkillsContract.moveScope>>();
expectTypeOf<{ resource: 'brain' }>().toExtend<NotFoundData<typeof getLocalBrain>>();
expectTypeOf<{ resource: 'brain' }>().toExtend<NotFoundData<typeof deleteLocalBrain>>();
expectTypeOf<NotFoundData<typeof getLocalBrain>>().not.toBeUnknown();
expectTypeOf<NotFoundData<typeof deleteLocalBrain>>().not.toBeUnknown();
expectTypeOf<NotFoundData<typeof getLocalCloudSlideSource>>().not.toBeUnknown();
expectTypeOf<NotFoundData<typeof localDeviceSkillsContract.moveScope>>().not.toBeUnknown();
