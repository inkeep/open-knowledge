import { expectTypeOf } from 'vitest';
import type { BrainPermissionAccess } from '../../brain-action-authority.ts';
import type { BrainMcpIdentity } from './handler.ts';

type Identity = Pick<BrainMcpIdentity, 'principal'>;
type Mapper = NonNullable<BrainMcpIdentity['mapActionRefusal']>;
type Decision = NonNullable<BrainMcpIdentity['getAuthorization']>;
type Host = NonNullable<BrainMcpIdentity['v1']>;
type Checked = Identity & { actionAccess: BrainPermissionAccess; mapActionRefusal: Mapper };
type Accepted<T> = T extends BrainMcpIdentity ? true : false;
expectTypeOf<Accepted<Identity>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<Identity & { v1: Host }>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<Checked & { getAuthorization: Decision }>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<Checked & { v1: Host }>>().toEqualTypeOf<true>();
expectTypeOf<Accepted<Checked>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<Checked & { v1: Host; getAuthorization: Decision }>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<Identity & { getAuthorization: Decision }>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<Identity & { actionAccess: BrainPermissionAccess }>>().toEqualTypeOf<false>();
expectTypeOf<Accepted<Identity & { mapActionRefusal: Mapper }>>().toEqualTypeOf<false>();
