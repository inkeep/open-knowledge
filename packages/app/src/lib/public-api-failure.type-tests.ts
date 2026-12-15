import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { type PublicApiCall, publicApiCall, publicApiFailureReason } from './public-api-failure';

const update = publicApiCall((api) => api.me.settings.update);
const read = publicApiCall((api) => api.me.settings.get);

publicApiFailureReason({ kind: 'timeout', source: 'transport' }, new Map(), update);
publicApiFailureReason({ kind: 'forbidden', source: 'api' }, new Map(), update);

// @ts-expect-error -- a gateway answer carries no API verdict, so a gateway failure is never "forbidden".
publicApiFailureReason({ kind: 'forbidden', source: 'gateway' }, new Map(), update);

// @ts-expect-error -- an answer from the API is never a transport-level network failure.
publicApiFailureReason({ kind: 'network', source: 'api' }, new Map(), update);

// @ts-expect-error -- only publicApiCall carries the contract brand, so a hand-built descriptor with every public member, here labelling a mutating procedure a read, is refused.
publicApiFailureReason({ kind: 'timeout', source: 'transport' }, new Map(), {
  procedure: 'me.settings.update',
  effect: 'read',
  method: 'PATCH',
  select: (api: PublicApiClient) => api.me.settings.update,
});

export const runsTheProcedureItNames: PublicApiCall<PublicApiClient['me']['settings']['get']> =
  read;

// @ts-expect-error -- a call runs the procedure its descriptor names, so a read descriptor cannot run an update.
export const runsAnotherProcedure: PublicApiCall<PublicApiClient['me']['settings']['update']> =
  read;
