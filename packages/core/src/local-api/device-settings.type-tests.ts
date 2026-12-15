import type { InferContractRouterInputs } from '@orpc/contract';
import { expectTypeOf } from 'vitest';
import type { DeviceSettingName } from '../settings/list.ts';
import type { updateLocalDeviceSettings } from './device-settings.ts';

type Change = InferContractRouterInputs<typeof updateLocalDeviceSettings>;
type ResetName = NonNullable<Change['reset']>[number];

expectTypeOf<ResetName>().toEqualTypeOf<DeviceSettingName>();
expectTypeOf<'editor.wordWrap'>().not.toExtend<ResetName>();
expectTypeOf<{ set: { 'editor.wordWrap': boolean } }>().not.toExtend<Change>();
