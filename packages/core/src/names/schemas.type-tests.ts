import type * as z from 'zod';
import type {
  BrainIdentity,
  BrainRef,
  CloudAccountRef,
  CloudBrainId,
  CloudPlaceRef,
  CloudServer,
  DeviceBrainId,
  PlaceRef,
} from './references.ts';
import type {
  BrainIdentitySchema,
  BrainRefSchema,
  CloudAccountRefSchema,
  CloudBrainIdSchema,
  CloudPlaceRefSchema,
  CloudServerSchema,
  DeviceBrainIdSchema,
  PlaceRefSchema,
} from './schemas.ts';

type Interchangeable<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

const _deviceBrainId: Expect<Interchangeable<z.output<typeof DeviceBrainIdSchema>, DeviceBrainId>> =
  true;
void _deviceBrainId;

const _cloudBrainId: Expect<Interchangeable<z.output<typeof CloudBrainIdSchema>, CloudBrainId>> =
  true;
void _cloudBrainId;

const _cloudServer: Expect<Interchangeable<z.output<typeof CloudServerSchema>, CloudServer>> = true;
void _cloudServer;

const _account: Expect<Interchangeable<z.output<typeof CloudAccountRefSchema>, CloudAccountRef>> =
  true;
void _account;

const _brainIdentity: Expect<Interchangeable<z.output<typeof BrainIdentitySchema>, BrainIdentity>> =
  true;
void _brainIdentity;

const _cloudPlace: Expect<Interchangeable<z.output<typeof CloudPlaceRefSchema>, CloudPlaceRef>> =
  true;
void _cloudPlace;

const _place: Expect<Interchangeable<z.output<typeof PlaceRefSchema>, PlaceRef>> = true;
void _place;

const _brainRef: Expect<Interchangeable<z.output<typeof BrainRefSchema>, BrainRef>> = true;
void _brainRef;

// @ts-expect-error -- a Cloud brain's id is not a device brain's id; a schema that mixed them would let a Cloud id key a brain on this computer.
const _crossedIds: Expect<Interchangeable<z.output<typeof CloudBrainIdSchema>, DeviceBrainId>> =
  true;
void _crossedIds;
