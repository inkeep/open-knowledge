import { parseBrainSkillBundleDoc } from '@inkeep/openknowledge-core/constants/cc1';
import type {
  RenamedAssetMapping,
  RenamedDocMapping,
} from '@inkeep/openknowledge-core/schemas/api';
import { docTabId, type RenamedFolderMapping } from './editor-tabs';
import type { RecoveredEditReason } from './recovered-edits';

export interface LocalRenameReconciliation {
  renamed: readonly RenamedDocMapping[];
  renamedFolders?: readonly RenamedFolderMapping[];
  renamedAssets?: readonly RenamedAssetMapping[];
  additionalRemovedDocNames?: readonly string[];
}

export type RenamedTabRouteWrite = 'push' | 'replace';

export interface LocalRemovalReconciliation {
  tabMountKeys?: ReadonlyMap<string, string>;
  itemKeys?: ReadonlyMap<string, string>;
  tabIdsToClose: readonly string[];
  docNamesToClear: readonly string[];
}

interface AuthRenameReconciliation {
  fromDocName: string;
  toDocName: string;
  announce: boolean;
}

interface AuthRemovalReconciliation {
  docName: string;
}

interface DraftChangedElsewhere {
  fromDocName: string;
  toDocName: string | null;
  wasActive: boolean;
}

export interface ClientRemovalReconciler {
  reconcileLocalRename(input: LocalRenameReconciliation): Promise<void>;
  reconcileLocalRemoval(input: LocalRemovalReconciliation): Promise<void>;
  reconcileLocalDraftRename(mapping: RenamedDocMapping): Promise<void>;
  reconcileLocalDraftDiscard(input: LocalRemovalReconciliation): Promise<void>;
  reconcileAuthRename(input: AuthRenameReconciliation): Promise<void>;
  reconcileAuthRemoval(input: AuthRemovalReconciliation): Promise<void>;
  reconcileDraftChangedElsewhere(input: DraftChangedElsewhere): void;
}

export interface ClientRemovalReconciliationPorts {
  captureRenameSnapshots(renamed: readonly RenamedDocMapping[]): void;
  beginAuthRenameFocus(fromDocName: string, toDocName: string): number | null;
  cancelRenameFocus(expectedGeneration?: number | null): void;
  getActivePoolDocName(): string | null;
  hasPooledDocument(docName: string): boolean;
  closeAndClear(docName: string, reason?: RecoveredEditReason): Promise<void>;
  renameAndClear?(fromDocName: string, toDocName: string): Promise<void>;
  renamePendingDraft(fromDocName: string, toDocName: string, retarget: () => void): Promise<void>;
  discardPendingDraft(docName: string): Promise<void>;
  openAndActivate(docName: string): void;
  remapTabs(input: {
    renamed: readonly RenamedDocMapping[];
    renamedFolders: readonly RenamedFolderMapping[];
    renamedAssets: readonly RenamedAssetMapping[];
    routeWrite: RenamedTabRouteWrite;
  }): void;
  closeTabs(tabIds: readonly string[]): void;
  currentTabMountKey(tabId: string): string | undefined;
  removeDocumentTab(docName: string): void;
  isSkillRelocating(scope: 'project', name: string): boolean;
  remapActiveTargetForRename(fromDocName: string, toDocName: string): boolean;
  clearActiveTargetForRemoval(docName: string): void;
  navigateToDocument(docName: string): void;
  announceFollowedRename(fromDocName: string, toDocName: string): void;
  navigateHome(): void;
  showDocumentDeletedState?(docName: string): boolean;
}

function uniqueDocNames(docNames: readonly string[]): string[] {
  return [...new Set(docNames)];
}

export function createClientRemovalReconciler(
  ports: ClientRemovalReconciliationPorts,
): ClientRemovalReconciler {
  return {
    async reconcileLocalRename({
      renamed,
      renamedFolders = [],
      renamedAssets = [],
      additionalRemovedDocNames = [],
    }) {
      ports.captureRenameSnapshots(renamed);
      const activePoolDocName = ports.getActivePoolDocName();
      const cleanupDocNames: string[] = [];
      for (const { fromPath, toPath } of renamed) {
        cleanupDocNames.push(fromPath);
        if (activePoolDocName !== toPath && ports.hasPooledDocument(toPath)) {
          cleanupDocNames.push(toPath);
        }
      }
      if (ports.renameAndClear) {
        for (const { fromPath, toPath } of renamed) {
          await ports.renameAndClear(fromPath, toPath);
        }
        cleanupDocNames.length = 0;
      }
      cleanupDocNames.push(...additionalRemovedDocNames);
      await Promise.all(
        uniqueDocNames(cleanupDocNames).map((docName) => ports.closeAndClear(docName)),
      );
      ports.remapTabs({ renamed, renamedFolders, renamedAssets, routeWrite: 'replace' });
    },

    async reconcileLocalRemoval({ tabMountKeys, itemKeys, tabIdsToClose, docNamesToClear }) {
      const holdsDeletedItem = (tabId: string) => {
        const mounted = ports.currentTabMountKey(tabId);
        if (tabMountKeys === undefined || mounted === undefined) return true;
        const deleted = [tabMountKeys.get(tabId), itemKeys?.get(tabId)].filter(
          (key) => key !== undefined,
        );
        return deleted.length === 0 || deleted.includes(mounted);
      };
      await Promise.all(
        uniqueDocNames(docNamesToClear)
          .filter((docName) => holdsDeletedItem(docTabId(docName)))
          .map((docName) => ports.closeAndClear(docName)),
      );
      ports.closeTabs(tabIdsToClose.filter(holdsDeletedItem));
    },

    async reconcileLocalDraftRename(mapping) {
      ports.captureRenameSnapshots([mapping]);
      await ports.renamePendingDraft(mapping.fromPath, mapping.toPath, () =>
        ports.remapTabs({
          renamed: [mapping],
          renamedFolders: [],
          renamedAssets: [],
          routeWrite: 'push',
        }),
      );
    },

    async reconcileLocalDraftDiscard({ tabIdsToClose, docNamesToClear }) {
      ports.closeTabs(tabIdsToClose);
      for (const docName of uniqueDocNames(docNamesToClear))
        await ports.discardPendingDraft(docName);
    },

    async reconcileAuthRename({ fromDocName, toDocName, announce }) {
      const focusGeneration = ports.beginAuthRenameFocus(fromDocName, toDocName);
      try {
        const wasActive = ports.getActivePoolDocName() === fromDocName;
        const renamed = [{ fromPath: fromDocName, toPath: toDocName }];
        ports.captureRenameSnapshots(renamed);
        if (ports.renameAndClear) await ports.renameAndClear(fromDocName, toDocName);
        else await Promise.all([ports.closeAndClear(fromDocName), ports.closeAndClear(toDocName)]);
        if (wasActive) ports.openAndActivate(toDocName);
        ports.remapTabs({ renamed, renamedFolders: [], renamedAssets: [], routeWrite: 'push' });
        const remappedActiveTarget = ports.remapActiveTargetForRename(fromDocName, toDocName);
        if (wasActive || remappedActiveTarget) {
          ports.navigateToDocument(toDocName);
          if (announce) ports.announceFollowedRename(fromDocName, toDocName);
        }
      } catch (error) {
        ports.cancelRenameFocus(focusGeneration);
        throw error;
      }
    },

    reconcileDraftChangedElsewhere({ fromDocName, toDocName, wasActive }) {
      ports.cancelRenameFocus();
      if (toDocName === null) {
        ports.removeDocumentTab(fromDocName);
        ports.clearActiveTargetForRemoval(fromDocName);
        if (wasActive && ports.showDocumentDeletedState?.(fromDocName) !== true)
          ports.navigateHome();
        return;
      }
      const renamed = [{ fromPath: fromDocName, toPath: toDocName }];
      if (wasActive) ports.openAndActivate(toDocName);
      ports.remapTabs({ renamed, renamedFolders: [], renamedAssets: [], routeWrite: 'push' });
      const remappedActiveTarget = ports.remapActiveTargetForRename(fromDocName, toDocName);
      if (wasActive || remappedActiveTarget) ports.navigateToDocument(toDocName);
    },

    async reconcileAuthRemoval({ docName }) {
      ports.cancelRenameFocus();
      const wasActive = ports.getActivePoolDocName() === docName;
      const skillBundle = parseBrainSkillBundleDoc(docName);
      const wasSkillRelocating =
        skillBundle !== null && ports.isSkillRelocating('project', skillBundle.name);
      await ports.closeAndClear(docName, 'document-deleted');
      if (wasSkillRelocating) return;
      ports.removeDocumentTab(docName);
      ports.clearActiveTargetForRemoval(docName);
      if (wasActive && ports.showDocumentDeletedState?.(docName) !== true) ports.navigateHome();
    },
  };
}
