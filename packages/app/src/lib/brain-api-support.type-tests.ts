import { type BrainApiConnection, callBrainApi, connectBrainApi } from './brain-api-support';
import type { BrainApiReadBinding, BrainRequestScope } from './public-api-client';
import { publicApiCall } from './public-api-failure';

declare const brain: BrainApiConnection;

const search = publicApiCall((api) => api.brains.search);

export const reportsTheContractName = callBrainApi(search, brain, (run, brainId) =>
  run({ brainId, query: 'notes', intent: 'full_text', limit: 5 }),
);

// @ts-expect-error -- the reported procedure name comes from the contract, so a hand-typed name is refused.
export const reportsAHandTypedName = callBrainApi('brains.search', brain, () =>
  Promise.resolve(null),
);

declare const scope: BrainRequestScope;
declare const readBinding: BrainApiReadBinding;

export const pinnedByScope = connectBrainApi('full', { scope });

export const pinnedByReadBinding = connectBrainApi('full', { readBinding });

// @ts-expect-error -- a connection takes one brain pin, so a scope and a read binding together are refused.
export const pinnedTwice = connectBrainApi('full', { scope, readBinding });
