// biome-ignore-all assist/source/organizeImports: each import form is a separate positive or negative case; merging or reordering them would erase cases and shift the asserted positions
// FIXTURE — drives `no-app-core-barrel-import.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each prefixed `p`): every module-reference form that names
// the bare core barrel, with or without a `?query` or `#hash` suffix. Negative cases (prefixed `n`): the adjacent shapes the rule must NOT
// match — declared subpaths, sibling packages sharing the prefix, the barrel name inside a
// string or a comment, and non-literal or member-call loads.

// === Positive cases — must fire ===

import { sharedExtensions } from '@inkeep/openknowledge-core'; // p value
import type { LinterConfig } from '@inkeep/openknowledge-core'; // p whole-declaration type
import { THEME_PLUGINS, type ThemePlugin } from '@inkeep/openknowledge-core'; // p mixed
import * as coreNamespace from '@inkeep/openknowledge-core'; // p namespace
import '@inkeep/openknowledge-core'; // p side-effect
import coreDefault from '@inkeep/openknowledge-core'; // p default
import coreRequired = require('@inkeep/openknowledge-core'); // p TS import-equals
export { FORM_WRITE_ORIGIN } from '@inkeep/openknowledge-core'; // p named re-export
export type { ConfigSchema } from '@inkeep/openknowledge-core'; // p type re-export
export * from '@inkeep/openknowledge-core'; // p star re-export
export * as coreStar from '@inkeep/openknowledge-core'; // p star-as re-export
export type CoreModule = typeof import('@inkeep/openknowledge-core'); // p typeof import type
export type CoreLinter = import('@inkeep/openknowledge-core').LinterConfig; // p import type
export const pDynamic = () => import('@inkeep/openknowledge-core'); // p literal dynamic import
export const pTemplate = () => import(`@inkeep/openknowledge-core`); // p template, no expressions
export const pRequire = () => require('@inkeep/openknowledge-core'); // p literal require
import coreRaw from '@inkeep/openknowledge-core?raw'; // p query suffix
import '@inkeep/openknowledge-core?v=1'; // p cache-busting query on a side-effect import
export const pHash = () => import('@inkeep/openknowledge-core#entry'); // p hash suffix

// === Negative cases — must NOT fire ===

import { getGitHubStars } from '@inkeep/openknowledge-core/utils/github-stars'; // n subpath
import type { CheckpointKind } from '@inkeep/openknowledge-core/constants/checkpoint-kinds'; // n type subpath
import { startServer } from '@inkeep/openknowledge-core/server'; // n pre-existing subpath
import { getLocalDir } from '@inkeep/openknowledge-server'; // n sibling package
import { cliMain } from '@inkeep/openknowledge'; // n prefix of the barrel name
import { extra } from '@inkeep/openknowledge-core-extra'; // n longer package sharing the prefix
export { UA_PATTERNS } from '@inkeep/openknowledge-core/constants/embedded-host'; // n subpath re-export
export * from '@inkeep/openknowledge-core/bridge'; // n subpath star re-export
export type BridgeModule = typeof import('@inkeep/openknowledge-core/bridge'); // n subpath import type
export const nDynamic = () => import('@inkeep/openknowledge-core/config-api'); // n subpath dynamic import
export const nRequire = () => require('@inkeep/openknowledge-core/bridge'); // n subpath require
import bridgeRaw from '@inkeep/openknowledge-core/bridge?raw'; // n subpath with a query suffix
import extraVersioned from '@inkeep/openknowledge-core-extra?v=1'; // n longer package with a query suffix
export const nString = '@inkeep/openknowledge-core'; // n ordinary string literal
export const nMessage = `install @inkeep/openknowledge-core`; // n template containing the name
// n the comment names '@inkeep/openknowledge-core' and must not fire
export const nComputed = (suffix: string) => import(`@inkeep/openknowledge-core${suffix}`); // n computed
export const nMember = (loader: { require(id: string): unknown }) =>
  loader.require('@inkeep/openknowledge-core'); // n member call, not the require builtin

export const used = [
  sharedExtensions,
  THEME_PLUGINS,
  coreNamespace,
  coreDefault,
  coreRequired,
  coreRaw,
  bridgeRaw,
  extraVersioned,
  getGitHubStars,
  startServer,
  getLocalDir,
  cliMain,
  extra,
];
export type UsedType = LinterConfig | ThemePlugin | CheckpointKind;
