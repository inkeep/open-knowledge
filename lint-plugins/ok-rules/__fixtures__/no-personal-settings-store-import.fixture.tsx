// biome-ignore-all format: fixture cases keep one diagnostic per marked line
// biome-ignore-all lint/performance/noDynamicNamespaceImportAccess: computed namespace access is a positive fixture case
// biome-ignore-all assist/source/organizeImports: each import form is a separate positive or negative case; merging or reordering them would erase cases and shift the asserted positions
// FIXTURE — drives `no-personal-settings-store-import.uncached.test.mjs` via shell-out to oxlint.
// Not part of the main lint: `__fixtures__/` is in `oxlint.config.ts#ignorePatterns`, and
// `__fixtures__/oxlint.fixtures.json` re-enables the rules for the test.
//
// Positive cases (one per line, each prefixed `p`): every form that reaches the store's write
// code by name, whatever module it comes through. Negative cases (prefixed `n`): the adjacent
// shapes the rule must NOT match: the store's siblings and its type, a longer name sharing the
// prefix, the name as a string, an object-literal key, a computed key through a variable, and a
// local export with no source.

import * as coreServer from '@inkeep/openknowledge-core/server'; // n namespace import alone

// === Positive cases — must fire ===

import { thisComputersSettingsFile } from '@inkeep/openknowledge-core/server'; // p named import
import { thisComputersSettingsFile as personalFile } from '@inkeep/openknowledge-core/server'; // p renamed import
import { thisComputersSettingsFile as deep } from '../../core/src/background-host/personal-settings.ts'; // p relative path
import { createThisComputersSettings } from '../../cli/src/background-host/endpoint/me-settings.ts'; // p the store itself
export { thisComputersSettingsFile as fileForStore } from '@inkeep/openknowledge-core/server'; // p re-export
export { createThisComputersSettings as storeFor } from '../../cli/src/background-host/endpoint/me-settings.ts'; // p renamed re-export
export const pMember = () => coreServer.thisComputersSettingsFile; // p namespace member
export const pComputed = () => coreServer['thisComputersSettingsFile']; // p computed member with a string
export const pDestructure = async () => (await import('@inkeep/openknowledge-core/server')).thisComputersSettingsFile; // p member of a dynamic import
export async function pPattern() { const { createThisComputersSettings: store } = await import('../../cli/src/background-host/endpoint/me-settings.ts'); return store; } // p destructured from a dynamic import

// === Negative cases — must NOT fire ===

import { readSettingsAtStart } from '@inkeep/openknowledge-core/server'; // n the start-up reader from the same module
import { accountSettingsCopyPath } from '@inkeep/openknowledge-core/server'; // n a sibling export of the same module
import type { ThisComputersSettings } from '../../cli/src/background-host/endpoint/me-settings.ts'; // n the store's type, which cannot write
import { settingsFileStore } from '@inkeep/openknowledge-server'; // n the general store a brain's file also uses
import { thisComputersSettingsFileText } from './elsewhere.ts'; // n a longer name sharing the prefix
export { readSettingsAtStart as readAtStart } from '@inkeep/openknowledge-core/server'; // n re-export of the reader
export const nString = 'thisComputersSettingsFile'; // n string literal
export const nObjectKey = { thisComputersSettingsFile: 'a key in an object literal' }; // n object literal key, not a pattern
export const nVariableKey = (thisComputersSettingsFile: string, table: Record<string, unknown>) => table[thisComputersSettingsFile]; // n computed member through a variable
const ownValue = 1;
export { ownValue as createThisComputersSettings }; // n a local export under the name, with no source
// n the comment names thisComputersSettingsFile and must not fire

export const used = [
  thisComputersSettingsFile,
  personalFile,
  deep,
  createThisComputersSettings,
  readSettingsAtStart,
  accountSettingsCopyPath,
  settingsFileStore,
  thisComputersSettingsFileText,
];
export type UsedType = ThisComputersSettings;

import { savedThemesInFolder as savedThemesInFolderImport } from '@inkeep/openknowledge-server'; // p theme named import
export { savedThemesInFolder as savedThemesInFolderExport } from '@inkeep/openknowledge-server'; // p theme re-export
export const savedThemesInFolderMember = () => coreServer.savedThemesInFolder; // p theme namespace member
export const savedThemesInFolderComputed = () => coreServer['savedThemesInFolder']; // p theme computed member
export const savedThemesInFolderDynamic = async () => (await import('@inkeep/openknowledge-server')).savedThemesInFolder; // p theme dynamic import member
export async function savedThemesInFolderPattern() { const { savedThemesInFolder: writer } = await import('@inkeep/openknowledge-server'); return writer; } // p theme dynamic import pattern
import { savedThemesInFolderText } from './elsewhere.ts'; // n longer theme name
export const savedThemesInFolderString = 'savedThemesInFolder'; // n theme name in a string
export const savedThemesInFolderObject = { savedThemesInFolder: 'key' }; // n theme object literal key
export const savedThemesInFolderVariable = (savedThemesInFolder: string, table: Record<string, unknown>) => table[savedThemesInFolder]; // n variable theme key
const savedThemesInFolderLocal = 1;
export { savedThemesInFolderLocal as savedThemesInFolder }; // n local theme export
export const savedThemesInFolderUsed = [savedThemesInFolderImport, savedThemesInFolderText];

import { saveSavedTheme as saveSavedThemeImport } from '@inkeep/openknowledge-server'; // p theme named import
export { saveSavedTheme as saveSavedThemeExport } from '@inkeep/openknowledge-server'; // p theme re-export
export const saveSavedThemeMember = () => coreServer.saveSavedTheme; // p theme namespace member
export const saveSavedThemeComputed = () => coreServer['saveSavedTheme']; // p theme computed member
export const saveSavedThemeDynamic = async () => (await import('@inkeep/openknowledge-server')).saveSavedTheme; // p theme dynamic import member
export async function saveSavedThemePattern() { const { saveSavedTheme: writer } = await import('@inkeep/openknowledge-server'); return writer; } // p theme dynamic import pattern
import { saveSavedThemeText } from './elsewhere.ts'; // n longer theme name
export const saveSavedThemeString = 'saveSavedTheme'; // n theme name in a string
export const saveSavedThemeObject = { saveSavedTheme: 'key' }; // n theme object literal key
export const saveSavedThemeVariable = (saveSavedTheme: string, table: Record<string, unknown>) => table[saveSavedTheme]; // n variable theme key
const saveSavedThemeLocal = 1;
export { saveSavedThemeLocal as saveSavedTheme }; // n local theme export
export const saveSavedThemeUsed = [saveSavedThemeImport, saveSavedThemeText];

import { updateSavedTheme as updateSavedThemeImport } from '@inkeep/openknowledge-server'; // p theme named import
export { updateSavedTheme as updateSavedThemeExport } from '@inkeep/openknowledge-server'; // p theme re-export
export const updateSavedThemeMember = () => coreServer.updateSavedTheme; // p theme namespace member
export const updateSavedThemeComputed = () => coreServer['updateSavedTheme']; // p theme computed member
export const updateSavedThemeDynamic = async () => (await import('@inkeep/openknowledge-server')).updateSavedTheme; // p theme dynamic import member
export async function updateSavedThemePattern() { const { updateSavedTheme: writer } = await import('@inkeep/openknowledge-server'); return writer; } // p theme dynamic import pattern
import { updateSavedThemeText } from './elsewhere.ts'; // n longer theme name
export const updateSavedThemeString = 'updateSavedTheme'; // n theme name in a string
export const updateSavedThemeObject = { updateSavedTheme: 'key' }; // n theme object literal key
export const updateSavedThemeVariable = (updateSavedTheme: string, table: Record<string, unknown>) => table[updateSavedTheme]; // n variable theme key
const updateSavedThemeLocal = 1;
export { updateSavedThemeLocal as updateSavedTheme }; // n local theme export
export const updateSavedThemeUsed = [updateSavedThemeImport, updateSavedThemeText];

import { deleteSavedTheme as deleteSavedThemeImport } from '@inkeep/openknowledge-server'; // p theme named import
export { deleteSavedTheme as deleteSavedThemeExport } from '@inkeep/openknowledge-server'; // p theme re-export
export const deleteSavedThemeMember = () => coreServer.deleteSavedTheme; // p theme namespace member
export const deleteSavedThemeComputed = () => coreServer['deleteSavedTheme']; // p theme computed member
export const deleteSavedThemeDynamic = async () => (await import('@inkeep/openknowledge-server')).deleteSavedTheme; // p theme dynamic import member
export async function deleteSavedThemePattern() { const { deleteSavedTheme: writer } = await import('@inkeep/openknowledge-server'); return writer; } // p theme dynamic import pattern
import { deleteSavedThemeText } from './elsewhere.ts'; // n longer theme name
export const deleteSavedThemeString = 'deleteSavedTheme'; // n theme name in a string
export const deleteSavedThemeObject = { deleteSavedTheme: 'key' }; // n theme object literal key
export const deleteSavedThemeVariable = (deleteSavedTheme: string, table: Record<string, unknown>) => table[deleteSavedTheme]; // n variable theme key
const deleteSavedThemeLocal = 1;
export { deleteSavedThemeLocal as deleteSavedTheme }; // n local theme export
export const deleteSavedThemeUsed = [deleteSavedThemeImport, deleteSavedThemeText];

import { createDeviceSettings } from '../../cli/src/background-host/endpoint/device-settings.ts'; // p device settings writer
