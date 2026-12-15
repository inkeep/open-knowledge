// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// biome-ignore-all lint/complexity/useLiteralKeys: a quoted operationId key is a positive fixture case
// FIXTURE — drives `no-hand-kept-operation-list.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each marked `p`): an array, `Set`, object key set or `switch`
// naming two or more operationIds from the published API documents. Negative cases (marked `n`):
// the adjacent shapes the rule must leave alone: one operationId, operationId-shaped names that no
// document publishes, computed keys, and operationIds passed as call arguments.

declare const operationId: string;
declare const meGet: string;
declare const workspacesList: string;
declare function lookUp(...names: string[]): void;

// === Positive cases — must fire ===

export const pSet = new Set(['me_get', 'workspaces_list']); // p a Set of public operations
export const pLocal = ['local_clientLogs_submit', 'local_agents_handOff']; // p local API operations
export const pTemplate = [`brains_get`, `brains_documents_get`]; // p template literals without interpolation
export const pMixed = ['me_get', 'not_an_operation', 'brains_get', meGet]; // p two operations among other entries
export const pKeys = { me_get: 1, workspaces_list: 2 }; // p an object keyed by operationId
export const pQuotedKeys = { 'brains_get': 'read', 'brains_documents_get': 'read' }; // p quoted keys
export function pSwitch() { switch (operationId) { case 'me_get': case 'brains_get': return true; default: return false; } } // p a switch over operations

// === Negative cases — must NOT fire ===

export const nSingle = new Set(['me_get']); // n one operation
export const nUnpublished = ['brains_fake_list', 'me_unknown_get']; // n operationId-shaped names no document publishes
export const nOneOfEach = ['me_get', 'not_an_operation']; // n one operation and one other string
export const nComputed = { [meGet]: 1, [workspacesList]: 2 }; // n computed keys
export const nIdentifiers = [meGet, workspacesList]; // n identifiers, not literals
export const nOneKey = { me_get: 1, other: 2 }; // n one operation key
export function nSwitch() { switch (operationId) { case 'me_get': return true; case 'other': return false; default: return false; } } // n a switch with one operation
export const nCall = () => lookUp('me_get', 'workspaces_list'); // n operationIds as call arguments
export const nInterpolated = [`brains_${operationId}`, `me_${operationId}`]; // n interpolated template literals
