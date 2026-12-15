// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// biome-ignore-all lint/performance/noDynamicNamespaceImportAccess: computed namespace access is a positive fixture case
// biome-ignore-all lint/complexity/useLiteralKeys: a computed member with a string is a positive fixture case
// biome-ignore-all assist/source/organizeImports: each import form is a separate positive or negative case; merging or reordering them would erase cases and shift the asserted positions
// FIXTURE — drives `no-workspace-role-parse.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each prefixed `p`): every form that reaches a workspace role
// reader by name. Negative cases (prefixed `n`): the adjacent shapes the rule must NOT match:
// the capability readers a gate should use, the role types, a longer name sharing a prefix, the
// name as a string, an object-literal key and a computed key through a variable.

import * as publicApi from '@inkeep/openknowledge-core/public-api'; // n namespace import alone

// === Positive cases — must fire ===

import { parseWorkspaceRoles } from '@inkeep/openknowledge-core/public-api'; // p named import
import { highestWorkspaceRole as topRole } from '@inkeep/openknowledge-core/public-api'; // p renamed import
import { highestWorkspaceRole as fromPath } from '../../../packages/core/src/public-api/workspace-member-decisions.ts'; // p relative path
export { parseWorkspaceRoles as rolesOf } from '@inkeep/openknowledge-core/public-api'; // p re-export
export const pMember = (role: string) => publicApi.parseWorkspaceRoles(role); // p namespace member
export const pComputed = (roles: readonly WorkspaceRole[]) => publicApi['highestWorkspaceRole'](roles); // p computed member with a string
export async function pPattern() { const { parseWorkspaceRoles: held } = await import('@inkeep/openknowledge-core/public-api'); return held; } // p destructured from a dynamic import

// === Negative cases — must NOT fire ===

import { can, readWorkspaceCapabilities, whyNot } from '@inkeep/openknowledge-core/public-api'; // n the capability readers
import type { WorkspaceRole } from '@inkeep/openknowledge-core/public-api'; // n the role types
export const nGate = (capabilities: Parameters<typeof readWorkspaceCapabilities>[0]) => can(readWorkspaceCapabilities(capabilities), 'viewAdmin'); // n a capability gate
export const nWhy = (capabilities: Parameters<typeof readWorkspaceCapabilities>[0]) => whyNot(readWorkspaceCapabilities(capabilities), 'manageBilling'); // n the reasons
export const nLonger = (value: { parseWorkspaceRolesLater: () => void }) => value.parseWorkspaceRolesLater; // n a longer name sharing the prefix
export const nString = 'parseWorkspaceRoles'; // n the name as a string
export const nKey = { highestWorkspaceRole: true }; // n an object-literal key
export const nVariable = (name: string) => (publicApi as Record<string, unknown>)[name]; // n a computed key through a variable
export type nTypes = [WorkspaceRole]; // n the type used
export const nUsed = [parseWorkspaceRoles, topRole, fromPath]; // n local names after import
