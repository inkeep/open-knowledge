import type { ReactNode } from 'react';
import {
  BrainFolderSyncPlaceholder,
  BrainGeneralPlaceholder,
  BrainPeoplePlaceholder,
  BrainPreferencesPlaceholder,
  BrainPublishedPagesPlaceholder,
  BrainSharedFilesPlaceholder,
  BrainStoragePlaceholder,
  BrainTrashPlaceholder,
} from '@/settings/sections/BrainSectionPlaceholders';
import {
  type BrainScreenSectionId,
  SETTINGS_FOLDER_SYNC_SECTION,
  SETTINGS_GENERAL_SECTION,
  SETTINGS_PEOPLE_SECTION,
  SETTINGS_STORAGE_SECTION,
} from './settings-sections';

export const BRAIN_SCREEN_PLACEHOLDERS = {
  [SETTINGS_GENERAL_SECTION]: BrainGeneralPlaceholder,
  [SETTINGS_PEOPLE_SECTION]: BrainSharedFilesPlaceholder,
  published: BrainPublishedPagesPlaceholder,
  preferences: BrainPreferencesPlaceholder,
  [SETTINGS_STORAGE_SECTION]: BrainStoragePlaceholder,
  trash: BrainTrashPlaceholder,
  [SETTINGS_FOLDER_SYNC_SECTION]: BrainFolderSyncPlaceholder,
} as const satisfies Readonly<Record<BrainScreenSectionId, () => ReactNode>>;

export function brainScreenPlaceholder(
  sectionId: BrainScreenSectionId,
  workspaceKind: 'team' | 'personal' | undefined,
): () => ReactNode {
  return sectionId === SETTINGS_PEOPLE_SECTION && workspaceKind === 'team'
    ? BrainPeoplePlaceholder
    : BRAIN_SCREEN_PLACEHOLDERS[sectionId];
}
