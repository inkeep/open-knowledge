import { expectTypeOf } from 'vitest';
import type { BrainActionAccess, BrainPermissionAccess } from './brain-action-authority.ts';

expectTypeOf<BrainPermissionAccess>().not.toExtend<BrainActionAccess>();
expectTypeOf<BrainActionAccess>().not.toExtend<BrainPermissionAccess>();
expectTypeOf<BrainActionAccess['require']>().parameters.toEqualTypeOf<[]>();
expectTypeOf<BrainActionAccess['requireView']>().parameters.toEqualTypeOf<[]>();

declare const lease: BrainActionAccess;
declare function takesRawAccess(access: BrainPermissionAccess): void;
// @ts-expect-error -- a lease leases the permission its route declares and takes no other
void lease.require('can_edit');
// @ts-expect-error -- a lease cannot stand in for the raw access a binder leases from
takesRawAccess(lease);
