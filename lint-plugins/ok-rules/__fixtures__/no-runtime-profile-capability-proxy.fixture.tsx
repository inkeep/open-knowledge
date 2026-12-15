// biome-ignore-all assist/source/organizeImports: each import form is a separate positive or negative case; merging or reordering them would erase cases and shift the asserted positions

import { hasBrainRuntime } from '@/lib/runtime-profile';
import { setBrainRuntime as setter, useHasBrainRuntime } from './runtime-profile';
import * as profileModule from '../lib/runtime-profile.ts';
export { isSearchAvailable } from '@/lib/runtime-profile';
export * from '@/lib/runtime-profile';
const lazyProfile = import('@/lib/runtime-profile');

declare const config: { runtimeProfile: string } | undefined;
declare const wire: string;
declare const runtimeProfile: string;
declare const mode: string;

const storeBacked = config?.runtimeProfile === 'store-backed';
const reversed = 'store-backed' !== wire;
// biome-ignore lint/suspicious/noDoubleEquals: the loose comparison is one of the positive cases
const standard = runtimeProfile == 'standard';
const notStandard = config?.runtimeProfile !== 'standard';
switch (runtimeProfile) {
  default:
}
switch (wire) {
  case 'store-backed':
    break;
  default:
}

import { setBrainRuntime as setterAlone } from '@/lib/runtime-profile';
import { hasBrainRuntime as fromElsewhere } from '@/lib/runtime-profiles';
import { hasLinkGraph } from '@/lib/brain-capabilities';

const standardMode = mode === 'standard';
const assigned: string = 'store-backed';
const lookalike = wire === 'store-backed-ish';
let reassigned = runtimeProfile;
reassigned = 'store-backed';

export { useSearchAvailable as searchReady } from '@/lib/runtime-profile';
import { 'useBrainRuntimeReady' as runtimeReady } from '@/lib/runtime-profile';
import { futureReader } from '@/lib/runtime-profile';
const templated = wire === `store-backed`;
switch (wire) {
  case `store-backed`:
    break;
  default:
}

export { setBrainRuntime as setProfile } from '@/lib/runtime-profile';
switch (mode) {
  case 'standard':
    break;
  default:
}

import * as setSearchProvider from '@/lib/runtime-profile';
import setBrainRuntime from '@/lib/runtime-profile';
import { 'setBrainRuntime' as setProfileByName } from '@/lib/runtime-profile';

export const uses = [
  hasBrainRuntime,
  setter,
  useHasBrainRuntime,
  profileModule,
  lazyProfile,
  storeBacked,
  reversed,
  standard,
  notStandard,
  setterAlone,
  fromElsewhere,
  hasLinkGraph,
  standardMode,
  assigned,
  lookalike,
  reassigned,
  runtimeReady,
  futureReader,
  templated,
  setSearchProvider,
  setBrainRuntime,
  setProfileByName,
];
