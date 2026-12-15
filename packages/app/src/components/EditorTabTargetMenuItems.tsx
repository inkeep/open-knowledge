import type { CloudSyncedItem } from '@inkeep/openknowledge-core/desktop-bridge';
import { useLingui } from '@lingui/react/macro';
import {
  FileTargetMenuItems,
  type FileTargetMenuItemsProps,
  type FileTargetMenuPrimitives,
} from '@/components/FileTargetMenuItems';
import { deleteActionLabel, useDeleteDestination } from '@/components/file-tree-trash-copy';
import { hasConfigPathSegment } from '@/components/file-tree-utils';
import { OpenInAgentEmptySpaceSubmenu } from '@/components/handoff/OpenInAgentEmptySpaceSubmenu';
import { useHandoffDispatch } from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { usePageList } from '@/components/PageListContext';
import {
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from '@/components/ui/base-context-menu';
import { useDocumentAccess } from '@/editor/document-access';
import type { DocumentIndex } from '@/editor/document-index';
import { hasLocalFs, useControlPlane } from '@/lib/brain-capabilities';
import { joinBrainPath } from '@/lib/brain-paths';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { hashFromAssetPath, hashFromFolderPath, hashFromListedDoc } from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import {
  buildSendToAiInputForActiveTarget,
  resolveActiveTargetRelativePath,
} from '@/lib/file-menu-target-resolvers';
import { gatedRowAction, mutationRowAction } from '@/lib/file-op-gating';
import {
  fileOpForTarget,
  useFileOpsCapabilities,
  useFileOpsWaitForSetup,
} from '@/lib/file-ops-capability-store';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionDuplicate,
} from '@/lib/file-tree-menu-action-events';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { useBrain } from '@/lib/use-brain';

export type EditorTabFileTarget = Extract<
  ResolvedNavigationTarget,
  { kind: 'asset' | 'doc' | 'folder' }
>;

const CONTEXT_FILE_TARGET_MENU_PRIMITIVES = {
  Group: ContextMenuGroup,
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubContent: ContextMenuSubContent,
  SubTrigger: ContextMenuSubTrigger,
} satisfies FileTargetMenuPrimitives;

function relativePathForTarget(target: EditorTabFileTarget, docExt?: string): string {
  if (target.kind !== 'doc' || /\.(md|mdx)$/i.test(target.docName)) {
    return resolveActiveTargetRelativePath(target);
  }
  return `${target.docName}${docExt ?? '.md'}`;
}

function hashForTabTarget(
  target: EditorTabFileTarget,
  documentIndex: DocumentIndex,
): string | null {
  switch (target.kind) {
    case 'doc':
      return hashFromListedDoc(documentIndex, target.docName);
    case 'folder':
      return hashFromFolderPath(target.folderPath);
    case 'asset':
      return hashFromAssetPath(target.assetPath);
  }
}

function syncedItemForTabTarget(target: EditorTabFileTarget): CloudSyncedItem {
  switch (target.kind) {
    case 'doc':
      return { kind: 'document', docName: target.docName };
    case 'folder':
      return { kind: 'folder', relPath: target.folderPath };
    case 'asset':
      return { kind: 'asset', relPath: target.assetPath };
  }
}

interface EditorTabTargetMenuItemsProps {
  docExt?: string;
  target: EditorTabFileTarget;
  onRename: () => void;
}

export function EditorTabTargetMenuItems({
  docExt,
  target,
  onRename,
}: EditorTabTargetMenuItemsProps) {
  const { t } = useLingui();
  const fileOps = useFileOpsCapabilities();
  const waitsForSetup = useFileOpsWaitForSetup();
  const { canEdit } = useDocumentAccess();
  const workspace = useBrain();
  const installStates = useInstalledAgents().states;
  const { dispatch } = useHandoffDispatch();
  const { documentIndex } = usePageList();
  const relativePath = relativePathForTarget(target, docExt);
  const linkHash = hashForTabTarget(target, documentIndex);
  const isManaged = hasConfigPathSegment(relativePath);
  const mutable = canEdit && !isManaged;
  const isAsset = target.kind === 'asset';
  const isFolder = target.kind === 'folder';
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const localFs = hasLocalFs();
  const syncedFolderActive = useSyncedFolderActive();
  const handoffInput = isAsset ? null : buildSendToAiInputForActiveTarget(target, workspace);
  const duplicateFileOp = fileOpForTarget('duplicate', target.kind);
  const cloud = useControlPlane().kind === 'cloud';
  const deletesTo = useDeleteDestination();
  const deleteAction = mutable
    ? mutationRowAction(fileOps, 'delete', target.kind, () => emitFileTreeMenuActionDelete(target))
    : undefined;

  const revealLabel = revealInFileManagerLabel(bridge?.platform ?? 'linux');
  const noWorkspaceHint = workspace ? null : t`No workspace`;
  const fullPath = workspace
    ? joinBrainPath(workspace.contentDir, relativePath, workspace.pathSeparator)
    : '';

  function revealAction(): FileTargetMenuItemsProps['reveal'] {
    if (!bridge) return undefined;
    if (localFs) {
      return {
        label: revealLabel,
        ariaLabel: noWorkspaceHint ? `${revealLabel}, ${noWorkspaceHint}` : revealLabel,
        disabled: !workspace,
        hint: noWorkspaceHint,
        onSelect: () => {
          if (!workspace) return;
          void bridge.shell.showItemInFolder(fullPath);
        },
      };
    }
    if (!syncedFolderActive) return undefined;
    return {
      label: revealLabel,
      onSelect: () => {
        void revealSyncedItem(syncedItemForTabTarget(target));
      },
    };
  }

  return (
    <FileTargetMenuItems
      primitives={CONTEXT_FILE_TARGET_MENU_PRIMITIVES}
      folderCreate={
        isFolder && !isManaged && (fileOps.createPage || fileOps.createFolder)
          ? {
              onNewFile: fileOps.createPage
                ? () => emitCreateTopLevelFile({ initialDir: target.folderPath })
                : undefined,
              onNewFolder: fileOps.createFolder
                ? () => emitCreateTopLevelFile({ initialDir: target.folderPath, kind: 'folder' })
                : undefined,
            }
          : undefined
      }
      reveal={revealAction()}
      openWithAi={
        isAsset || !localFs ? undefined : (
          <OpenInAgentEmptySpaceSubmenu
            input={handoffInput}
            installStates={installStates}
            dispatch={dispatch}
          />
        )
      }
      copyFullPath={
        localFs
          ? {
              disabled: !workspace,
              onSelect: () => {
                if (!workspace) return;
                copyFullPathWithToast(fullPath);
              },
            }
          : undefined
      }
      onCopyLink={cloud && linkHash !== null ? () => copyLinkForHash(linkHash) : undefined}
      onCopyRelativePath={() => copyRelativePathWithToast(relativePath)}
      duplicate={
        mutable
          ? gatedRowAction(
              fileOps[duplicateFileOp] === true,
              duplicateFileOp,
              () => emitFileTreeMenuActionDuplicate(target),
              waitsForSetup,
            )
          : undefined
      }
      rename={mutable ? mutationRowAction(fileOps, 'rename', target.kind, onRename) : undefined}
      delete={deleteAction && { ...deleteAction, label: deleteActionLabel(deletesTo) }}
    />
  );
}
