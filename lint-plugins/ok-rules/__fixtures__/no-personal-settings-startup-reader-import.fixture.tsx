// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// biome-ignore-all lint/performance/noDynamicNamespaceImportAccess: computed namespace access is a positive fixture case
// biome-ignore-all assist/source/organizeImports: separate import forms are fixture cases with exact diagnostic positions
import * as coreServer from '@inkeep/openknowledge-core/server'; // n namespace import alone

import { readSettingsAtStart } from '@inkeep/openknowledge-core/server'; // p named import
import { readSettingsAtStart as readAtStart } from '@inkeep/openknowledge-core/server'; // p renamed import
import { readSettingsAtStart as deep } from '../../core/src/background-host/personal-settings.ts'; // p relative import
export { readSettingsAtStart as startupReader } from '@inkeep/openknowledge-core/server'; // p re-export
export { readSettingsAtStart as deepReader } from '../../core/src/background-host/personal-settings.ts'; // p relative re-export
export const pMember = () => coreServer.readSettingsAtStart; // p namespace member
export const pComputed = () => coreServer['readSettingsAtStart']; // p computed literal member
export const pDynamic = async () => (await import('@inkeep/openknowledge-core/server')).readSettingsAtStart; // p dynamic import member
export async function pPattern() { const { readSettingsAtStart: reader } = await import('@inkeep/openknowledge-core/server'); return reader; } // p dynamic import pattern
import { 'readSettingsAtStart' as quotedReader } from '@inkeep/openknowledge-core/server'; // p literal imported name

import { readSettingsAtStartText } from './elsewhere.ts'; // n longer name with the same prefix
import { readAccountSettingsCopy } from '@inkeep/openknowledge-core/server'; // n sibling read
export const nString = 'readSettingsAtStart'; // n name in a string
export const nObject = { readSettingsAtStart: 'key' }; // n object literal key
export const nVariable = (readSettingsAtStart: string, values: Record<string, unknown>) => values[readSettingsAtStart]; // n computed variable key
const ownValue = 1;
export { ownValue as readSettingsAtStart }; // n local export without a source
export const used = [readSettingsAtStart, readAtStart, deep, quotedReader, readSettingsAtStartText, readAccountSettingsCopy];
