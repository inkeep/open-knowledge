import { isDocumentOverOpenByteLimit } from '@inkeep/openknowledge-core/constants/document-open';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import type { CloudSyncedItem } from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  HandoffOutcome,
  HandoffTarget,
  InstallState,
} from '@inkeep/openknowledge-core/handoff';
import { brainKey, identityOf } from '@inkeep/openknowledge-core/names';
import { directorySortSpecKey } from '@inkeep/openknowledge-core/namespace/order';
import { isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import {
  CreateFolderSuccessSchema,
  type DeletePathSuccess,
  DeletePathSuccessSchema,
  normalizeDeleteReceipt,
  PublicDuplicatePathSuccessSchema,
  standingDeleteOf,
} from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { msg, plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import {
  type ContextMenuItem,
  type ContextMenuOpenContext,
  FILE_TREE_TAG_NAME,
  type FileTreeDropResult,
  type FileTreeRenameEvent,
  type FileTree as PierreFileTreeModel,
} from '@pierre/trees';
import { FileTree as PierreFileTree, useFileTree } from '@pierre/trees/react';
import { FolderOpen, Info, RefreshCw, TriangleAlert } from 'lucide-react';
import { useTheme } from 'next-themes';
import {
  type DragEvent as ReactDragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  startTransition,
  useEffect,
  useEffectEvent,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { z } from 'zod';
import { takeFilesArrivalFocus } from '@/cloud-web/files-arrival';
import { Confirmation } from '@/components/confirmation/confirmation';
import { DeleteConfirmationDialog } from '@/components/DeleteConfirmationDialog';
import { EntityName, renderEntityName, renderFilePath } from '@/components/entity-name';
import {
  captureExternalDrop,
  collectDroppedFiles,
  type DroppedRoot,
  type DropRefusal,
  MAX_BYTES_PER_DROP,
  MAX_FILES_PER_DROP,
  refuseDrop,
} from '@/components/external-drop-entries';
import {
  FileTargetMenuItems,
  type FileTargetMenuItemsProps,
  type FileTargetMenuPrimitives,
} from '@/components/FileTargetMenuItems';
import {
  EXCALIDRAW_FILE_ICON_VIEWBOX,
  MARKDOWN_FILE_ICON_VIEWBOX,
} from '@/components/file-entry-icon';
import { isReportableFileStatus } from '@/components/file-status-copy';
import { FileStatusMenuSection } from '@/components/file-status-menu-section';
import { FileStatusPopover } from '@/components/file-status-popover';
import {
  collectTreeFolderPathsFromDocuments,
  computeTreeAncestorPaths,
  computeTreeDropDestinationPath,
  createTreePlaceholder,
  documentsToTreePaths,
  fileEntryToTreePath,
  findEntryByTreePath,
  folderPathToTreeDirectoryPath,
  isExternalFileDrag,
  namedPlaceholderDestination,
  parentFolderPathForTreeItemDropTarget,
  relativePathForTreeItem,
  stripTrailingSlash,
  treeDirectoryPathToFolderPath,
  treeItemToTarget,
  treePathSignature,
} from '@/components/file-tree-adapter';
import {
  anyTreePathOverlaps,
  type BusyClaim,
  releaseWhenSettled,
  rowActionsHeld,
  treeBusyPlaces,
} from '@/components/file-tree-busy-places';
import { startCloudSidebarUpload } from '@/components/file-tree-cloud-upload';
import { createFileTreeStyle, FILE_TREE_DENSITY_OPTIONS } from '@/components/file-tree-density';
import { applyExtensionBadges } from '@/components/file-tree-extension-badge';
import { watchFolderPrefetchIntent } from '@/components/file-tree-folder-loading';
import {
  AGENT_DECORATION_ICON_ID,
  BROKEN_LINK_DECORATION_ICON_ID,
  EXCALIDRAW_FILE_ICON_ID,
  FILE_TREE_DECORATION_SPRITE_SHEET,
  LINK_DECORATION_ICON_ID,
  MARKDOWN_FILE_ICON_ID,
} from '@/components/file-tree-icon-sprite';
import {
  applyLocalOnlyDescriptions,
  FILE_TREE_LOCAL_ONLY_CSS,
  openLocalOnlyFile,
} from '@/components/file-tree-local-only';
import { entryParentPath, upsertDirectoryEntries } from '@/components/file-tree-merge';
import {
  FILE_TREE_OFFLINE_CSS,
  loadedPaths,
  OFFLINE_UNAVAILABLE_ROW_ATTR,
  offlineUnavailableTreePaths,
} from '@/components/file-tree-offline';
import {
  applyDeleteToDocuments,
  applyDuplicateToDocuments,
  applyRenameToDocuments,
  canonicalizeAssetTargetForDelete,
  entryIdentity,
  type FileTreeDeleteTarget,
  type FileTreeTarget,
  knownPathKind,
  type RenamedAssetMapping,
  type RenamedDocMapping,
  type RenamedFolderMapping,
  remapActivePath,
  targetIdentity,
} from '@/components/file-tree-operations';
import {
  alternateMarkdownTreePath,
  buildRowDecorationIndex,
  collectTabsToCloseForDelete,
  deleteTargetCoversPendingCreate,
  hasSameStemMarkdownSiblingTreePath,
  isAgentTreePath,
  isEditableKeyboardTarget,
  localOnlyTreePaths,
  parseAlreadyExistsRenamePath,
  resolveDuplicableKeyboardTarget,
  resolveKeyboardDeleteTargets,
  selectedTreePathsToDeleteTargets,
} from '@/components/file-tree-path-helpers';
import {
  type HeldTreeCreate,
  holdPendingTreeCreate,
  onPendingCreatesNeedFolderReread,
  treePathsAwaitingCreate,
  usePendingTreeCreates,
  withPendingTreeCreates,
} from '@/components/file-tree-pending-creates';
import {
  holdPendingTreeRemoval,
  type PendingTreeRemoval,
  removalCovers,
  trackTrash,
  trashesTouching,
  usePendingTreeRemovals,
  withoutPendingTreeRemovals,
} from '@/components/file-tree-pending-removals';
import {
  stillUploadingTreePaths,
  withPendingUploadRows,
} from '@/components/file-tree-pending-uploads';
import {
  FILE_TREE_RENAME_INPUT_CSS,
  observeRenameInputAffordance,
} from '@/components/file-tree-rename-chip';
import { FileTreeRenameHint, type RenameHint } from '@/components/file-tree-rename-hint';
import { getFileExtension, inlineDestination } from '@/components/file-tree-rename-validation';
import { FileTreeRowMenu } from '@/components/file-tree-row-menu';
import {
  FILE_TREE_SEARCH_CSS,
  FILE_TREE_SEARCH_EMPTY_ATTR,
  FILE_TREE_SEARCH_LOADING_ATTR,
  keepFileTreeSearchInputLabeled,
  refreshFileTreeSearch,
} from '@/components/file-tree-search';
import {
  previewTabIdForTreePath,
  resolveFileTreeSelection,
  resolveFileTreeSelectionAction,
  treePathForDocument,
} from '@/components/file-tree-selection';
import {
  fileTreeCaretHitAreaCss,
  OK_FILE_TREE_READONLY_UNSAFE_CSS,
  stampRowTitles,
} from '@/components/file-tree-shared';
import { type FileRowStatus, fileStatusesByTreePath } from '@/components/file-tree-status';
import {
  fileTreeRowHeight,
  fileTreeRowMenuComposition,
  noteFileTreePointer,
  openFileTreeRowMenuOnTouch,
} from '@/components/file-tree-touch';
import {
  buildTrashConfirmCopyWeb,
  deleteActionLabel,
  deleteBlockedByConflictsTitle,
  deleteFailedDetail,
  deleteFailedTitle,
  folderPageThroughLinks,
  notMovedToTrashDescription,
  trashTargetDisplayName,
  treePathDisplayName,
  useDeleteDestination,
} from '@/components/file-tree-trash-copy';
import {
  applyUploadStateIndicators,
  assetUploadingRefusalMessage,
  FILE_TREE_UPLOAD_STATE_CSS,
} from '@/components/file-tree-upload-state';
import {
  type FileEntry,
  hasConfigPathSegment,
  isAssetEntry,
  isDocumentEntry,
  isFolderEntry,
  isHiddenByHiddenFilesToggle,
} from '@/components/file-tree-utils';
import {
  largeFileNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { usePageList } from '@/components/PageListContext';
import { RenameLinkWarning } from '@/components/RenameLinkWarning';
import { RestartServerButton } from '@/components/RestartServerButton';
import { sidebarDragPayloadForTreePath } from '@/components/sidebar-drag-payload';
import { Button } from '@/components/ui/base-button';
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Skeleton } from '@/components/ui/skeleton';
import { Spinner } from '@/components/ui/spinner';
import {
  asDirectoryHandle,
  dropHiddenMirroredSelection,
  markHiddenOpenPageMirrored,
  restoreMirroredSelection,
  useSelectionMirror,
} from '@/components/use-selection-mirror';
import { type OpenTargetOptions, useDocumentContext } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import {
  assetTabId,
  docTabId,
  folderTabId,
  listedTabItems,
  parseEditorTabId,
  remapPathForFolderRenames,
  tabItemKey,
} from '@/editor/editor-tabs';
import {
  noteUploadsStoppedOnLeave,
  useCloudUploadRetryingPaths,
  useCloudUploadWaitingPaths,
} from '@/editor/image-upload/cloud-upload-queue';
import { uploadsWhileSettingUpMessage } from '@/editor/image-upload/upload-admission';
import { assetStillUploadingMessage } from '@/editor/image-upload/upload-failure';
import {
  toastUploadFailure,
  uploadFailureOfFile,
  uploadRefusalCopy,
} from '@/editor/image-upload/upload-refusal-copy';
import { openHashHrefInNewTab } from '@/editor/internal-link-helpers';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import { requestPreviewTabPromotionForTab } from '@/editor/preview-tab-promotion';
import {
  beginExplicitRenameFocus,
  cancelRenameFocusIntent,
  resolveExplicitRenameFocus,
} from '@/editor/rename-focus-intent';
import { useConflicts } from '@/hooks/use-conflicts';
import { useOfflineStatus } from '@/hooks/use-offline-status';
import { currentRoute } from '@/lib/app-route';
import { useDroppedUploadRows, useSettledAssetRows } from '@/lib/arriving-asset-links';
import { useAssetUploadStatuses } from '@/lib/asset-upload-status';
import {
  brainCapabilities,
  getCloudBrain,
  hasLocalFs,
  useControlPlane,
  useLocalFilesConfirmed,
} from '@/lib/brain-capabilities';
import { joinBrainPath } from '@/lib/brain-paths';
import { getShownBrain } from '@/lib/brain-scope';
import { formatLocalizedFileSize } from '@/lib/byte-size';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import {
  deleteRefusalSentence,
  deleteStep,
  finishBeforeUndo,
  offerFileOpUndo,
  recordFileOp,
  registerFileOpPerformer,
  type TrashedItem,
  type TreeItem,
  type TreeMove,
  toastCutShort,
  trashedItem,
  undoOrRedoFileOp,
} from '@/lib/content-trash';
import { copyFullPathWithToast, copyRelativePathWithToast } from '@/lib/copy-text-with-toast';
import { createPageErrorMessage, showCreatePageError } from '@/lib/create-page';
import { createPageRequest } from '@/lib/create-page-request';
import {
  hashFromAssetPath,
  hashFromDocOrArtifactName,
  hashFromFolderPath,
  isSameHash,
  pushHashWithoutNavigation,
} from '@/lib/doc-hash';
import { copyLinkForHash } from '@/lib/document-link';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { fetchDocumentListShared } from '@/lib/documents-fetch';
import { resolveErrorMessage } from '@/lib/error-state';
import {
  duplicateUnavailableMessage,
  gatedRowAction,
  linkOnlyDeletableMessage,
  mutationRowAction,
} from '@/lib/file-op-gating';
import { fileOpShortcutDirection, registerFileOpTreeHost } from '@/lib/file-op-shortcut';
import {
  fileOpForTarget,
  fileOpsWaitForSetup,
  useFileOpsCapabilities,
  useFileOpsWaitForSetup,
} from '@/lib/file-ops-capability-store';
import {
  subscribeToFileTreeMenuActionDelete,
  subscribeToFileTreeMenuActionDuplicate,
  subscribeToFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import { deepActiveElement } from '@/lib/focus-return';
import { isNativeImeCompositionKey } from '@/lib/ime-composition';
import { lastInputWasKeyboard, trackInputModality } from '@/lib/input-modality';
import { sendFileDelete, sendKeyedFileChange } from '@/lib/keyed-file-change';
import { isPagePath, pageExtensionOf } from '@/lib/listed-entry';
import { readShownLocalBrainFolder } from '@/lib/local-brain-folder';
import { messageContent, messageText, type ProseMessage } from '@/lib/named-message';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import {
  appliedBeforeFailing,
  parseStrandedDocs,
  refusedBeforeApplying,
} from '@/lib/parse-api-error';
import { parseServerResponse, parseSuccessOrWarn } from '@/lib/parse-server-response';
import { normalizePathInput } from '@/lib/path-input';
import { pathInputError, pathInputHint } from '@/lib/path-input-message';
import { presentedPendingBrain, usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { deletePendingDraftPath, renamePendingDraftPath } from '@/lib/pending-draft-file-ops';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import {
  type BrainRequestScope,
  cutInFlight,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import { thrownWriteMayHaveApplied, writeOutcomeUnknown } from '@/lib/public-api-failure';
import { unconfirmedFileChangeGuidance } from '@/lib/public-api-guidance';
import { recordRenameLinkRepair } from '@/lib/rename-link-repair';
import { RenamePathReceiptSchema } from '@/lib/rename-path-receipt';
import { renderLocalizedMessage, renderOnLocaleChange } from '@/lib/render-localized-message';
import { brainNameOf } from '@/lib/shown-brain-listing';
import {
  forgetSidebarDragPayload,
  hasSidebarDragType,
  writeSidebarDragPayload,
} from '@/lib/sidebar-drag';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { toast } from '@/lib/toast';
import { showUnconfirmedChange } from '@/lib/unconfirmed-change-toast';
import { advertisedOrCompiledUploadLimits, useUploadLimits } from '@/lib/upload-limits-store';
import { cn } from '@/lib/utils';
import { useSettingValue } from '@/settings/root/use-setting';
import { useFileSidebar } from './FileSidebarProvider';
import {
  FILE_TREE_NESTED_FILES_CSS,
  nestToggleRowPath,
  watchNestedFileRows,
} from './file-tree-nested-rows';
import {
  type NestedFileParents,
  type NestedRowState,
  NO_NESTED_PARENTS,
  NO_NESTED_ROWS,
  nestedFileParents,
  nestedFileView,
  nestedRowStates,
  nestedRowStatesSignature,
  pinnedNestPagesFor,
  withHiddenTailsOnTheirPage,
  withNestPageExpanded,
  withNestPagesExpanded,
} from './file-tree-nesting';
import {
  expandedFoldersMovedBy,
  type FolderExpansionState,
  foldersMovedBy,
  foldersStillCarried,
  treeMovesToConfirmedPaths,
  withPendingTreeMoves,
} from './file-tree-pending-moves';
import {
  compareFileTreeCandidates,
  directoryPagingTailPaths,
  entryByTreePath,
  treePathSortCandidate,
} from './file-tree-sort';
import { OpenInAgentContextSubmenu } from './handoff/OpenInAgentContextSubmenu';
import {
  buildFolderHandoffInput,
  buildHandoffInput,
  type HandoffDispatchInput,
  type HandoffDispatchOptions,
  useHandoffDispatch,
} from './handoff/useHandoffDispatch';
import { useInstalledAgents } from './handoff/useInstalledAgents';
import { cancelHoverPrewarm, scheduleHoverPrewarm } from './sidebar-hover-prewarm';
import { useFileTreeListing } from './use-file-tree-listing';

interface ExternalUpload {
  readonly file: File;
  readonly parentDir: string;
  readonly path: string;
}

const FOLDER_DROP_FAILURES_LISTED = 3;

interface FolderDropFailure {
  readonly path: string;
  readonly text: string;
  readonly notice: ReactNode;
}

function renderListedNotices(
  entries: readonly { readonly key: string; readonly notice: ReactNode }[],
) {
  const listed =
    entries.length > FOLDER_DROP_FAILURES_LISTED + 1
      ? entries.slice(0, FOLDER_DROP_FAILURES_LISTED)
      : entries;
  const hidden = entries.length - listed.length;
  return (
    <>
      {listed.map(({ key, notice }) => (
        <span key={key} className="block">
          {notice}
        </span>
      ))}
      {hidden > 0 ? (
        <span className="block">
          <Plural value={hidden} one="and # more" other="and # more" />
        </span>
      ) : null}
    </>
  );
}

interface ExternalDrop {
  readonly parentDir: string;
  readonly uploads: readonly ExternalUpload[];
  readonly unreadableFiles: readonly string[];
  readonly unreadableFolders: readonly string[];
  readonly summarized: boolean;
}

function folderUnder(parentDir: string, folders: readonly string[]): string {
  return [parentDir, ...folders].filter((segment) => segment !== '').join('/');
}

interface ExternalFileDropTarget {
  parentDir: string;
  row: HTMLElement | null;
  root: HTMLElement | null;
}

interface ExternalFileDropAffordanceRef {
  current: {
    row: HTMLElement | null;
    root: HTMLElement | null;
  };
}

function clearExternalFileDropAffordance(ref: ExternalFileDropAffordanceRef) {
  const current = ref.current;
  current.row?.removeAttribute(FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR);
  current.root?.removeAttribute(FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR);
  ref.current = { row: null, root: null };
}

function setExternalFileDropAffordance(
  ref: ExternalFileDropAffordanceRef,
  target: ExternalFileDropTarget,
) {
  const current = ref.current;
  if (current.row === target.row && current.root === target.root) return;
  clearExternalFileDropAffordance(ref);
  target.row?.setAttribute(FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR, 'true');
  target.root?.setAttribute(FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR, 'true');
  ref.current = { row: target.row, root: target.root };
}

function fileTreeTargetFromNavigationTarget(
  target: ResolvedNavigationTarget,
): FileTreeTarget | null {
  if (target.kind === 'doc' || target.kind === 'folder-index') {
    return {
      kind: 'file',
      path: target.documentPath,
      name: target.documentPath.split('/').pop() ?? target.documentPath,
    };
  }
  if (target.kind === 'folder') {
    return {
      kind: 'folder',
      path: target.folderPath,
      name: target.folderPath.split('/').pop() ?? target.folderPath,
    };
  }
  if (target.kind === 'asset') {
    return {
      kind: 'asset',
      path: target.assetPath,
      name: target.assetPath.split('/').pop() ?? target.assetPath,
    };
  }
  return null;
}

function warnUnsupportedMenuTarget(
  action: 'delete' | 'duplicate' | 'rename',
  target: ResolvedNavigationTarget,
): void {
  console.warn(
    JSON.stringify({
      event: `file-tree-menu-action-${action}-unsupported-kind`,
      kind: target.kind,
    }),
  );
}

const NO_TREE_PATHS: ReadonlySet<string> = new Set();

const ReceivedDeleteSchema = z.preprocess(normalizeDeleteReceipt, DeletePathSuccessSchema);

const FILE_TREE_ROOT_DROP_CSS = `
  [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"] {
    position: relative;
  }
  [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"]::after {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 20;
    border-radius: 0.375rem;
    box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--color-primary) 80%, transparent);
    background: color-mix(in oklab, var(--color-primary) 6%, transparent);
    pointer-events: none;
  }
  /* Forced-colors (Windows High Contrast) suppresses box-shadow and overrides
     color-mix backgrounds, so the ring above would vanish. Borders survive
     forced-colors — fall back to a system Highlight border (mirrors the JSX
     in-range halo fallback in globals.css). */
  @media (forced-colors: active) {
    [data-file-tree-virtualized-root][data-file-tree-root-drag-target="true"]::after {
      border: 2px solid Highlight;
    }
  }
`;

const FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR = 'data-ok-external-file-drop-target';
const FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR = 'data-ok-external-file-drop-root-target';

const FILE_TREE_EXTERNAL_FILE_DROP_CSS = `
  [data-type="item"][${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"] {
    background: color-mix(in oklab, var(--color-primary) 10%, transparent);
    box-shadow: inset 0 0 0 1px color-mix(in oklab, var(--color-primary) 72%, transparent);
  }
  [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"] {
    position: relative;
  }
  [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"]::after {
    content: "";
    position: absolute;
    inset: 0;
    z-index: 20;
    border-radius: 0.375rem;
    box-shadow: inset 0 0 0 2px color-mix(in oklab, var(--color-primary) 80%, transparent);
    background: color-mix(in oklab, var(--color-primary) 6%, transparent);
    pointer-events: none;
  }
  @media (forced-colors: active) {
    [data-type="item"][${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"] {
      outline: 2px solid Highlight;
      outline-offset: -2px;
    }
    [data-file-tree-virtualized-root][${FILE_TREE_EXTERNAL_FILE_DROP_ROOT_ATTR}="true"]::after {
      border: 2px solid Highlight;
    }
  }
`;

const FILE_TREE_CREATION_CLEARED_ATTR = 'data-ok-creation-cleared';
const FILE_TREE_CREATION_CLEARED_CSS = `
  :host([${FILE_TREE_CREATION_CLEARED_ATTR}]) [data-item-focused="true"] {
    --trees-focus-ring-color: transparent;
  }
`;

const FILE_TREE_ICONS = {
  set: 'complete',
  spriteSheet: FILE_TREE_DECORATION_SPRITE_SHEET,
  byFileExtension: {
    md: { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX },
    mdx: { name: MARKDOWN_FILE_ICON_ID, viewBox: MARKDOWN_FILE_ICON_VIEWBOX },
    excalidraw: {
      name: EXCALIDRAW_FILE_ICON_ID,
      viewBox: EXCALIDRAW_FILE_ICON_VIEWBOX,
    },
  },
} as const;

const FILE_TREE_NAME_FOREGROUND_CSS = `
  [data-type="item"]:not([data-item-selected="true"]):not([data-item-git-status]):not([${OFFLINE_UNAVAILABLE_ROW_ATTR}]) > [data-item-section="content"] {
    color: var(--file-tree-foreground, var(--trees-fg));
  }
`;

const FILE_TREE_FOLDER_CARET_CSS = fileTreeCaretHitAreaCss(
  '[data-type="item"][data-item-type="folder"]:not([data-file-tree-sticky-row="true"]) > [data-item-section="icon"]',
);

const FILE_TREE_TOUCH_RETAINED_HOVER_ROW_SELECTOR = `[role="treeitem"][aria-selected="false"]:hover:not(
  [data-item-context-hover="true"],
  [data-item-focused="true"],
  :focus-visible,
  [data-item-drag-target="true"],
  [data-item-dragging="true"],
  [${FILE_TREE_EXTERNAL_FILE_DROP_TARGET_ATTR}="true"]
)`;

const FILE_TREE_TOUCH_RETAINED_HOVER_CSS = `
  @media (any-hover: none) {
    ${FILE_TREE_TOUCH_RETAINED_HOVER_ROW_SELECTOR} {
      --trees-bg-muted: var(--trees-bg);
    }
    ${FILE_TREE_TOUCH_RETAINED_HOVER_ROW_SELECTOR}[${OFFLINE_UNAVAILABLE_ROW_ATTR}] [data-item-section="content"] {
      color: var(--muted-foreground);
    }
  }
`;

const FILE_TREE_ROW_MENU_CSS = `
  [data-item-context-menu-button-visibility="when-needed"]:not([data-item-has-context-menu-trigger]) > [data-item-section="action"],
  [data-is-scrolling] [data-item-context-menu-button-visibility="when-needed"] > [data-item-section="action"] {
    display: none;
  }
  [data-type="context-menu-anchor"] {
    right: auto;
    inset-inline-end: var(--trees-context-menu-trigger-inline-offset);
  }
`;

const FILE_TREE_UNSAFE_CSS = [
  OK_FILE_TREE_READONLY_UNSAFE_CSS,
  FILE_TREE_NAME_FOREGROUND_CSS,
  FILE_TREE_FOLDER_CARET_CSS,
  FILE_TREE_TOUCH_RETAINED_HOVER_CSS,
  FILE_TREE_ROW_MENU_CSS,
  FILE_TREE_UPLOAD_STATE_CSS,
  FILE_TREE_OFFLINE_CSS,
  FILE_TREE_LOCAL_ONLY_CSS,
  FILE_TREE_RENAME_INPUT_CSS,
  FILE_TREE_ROOT_DROP_CSS,
  FILE_TREE_EXTERNAL_FILE_DROP_CSS,
  FILE_TREE_CREATION_CLEARED_CSS,
  FILE_TREE_NESTED_FILES_CSS,
  FILE_TREE_SEARCH_CSS,
].join('\n');

interface PendingCreate {
  readonly kind: 'file' | 'folder';
  renamePath: string;
  readonly row: HeldTreeCreate;
  disposeListeners: () => void;
  watchField: () => void;
  host: Element | null;
}

function treeGone(pending: PendingCreate): boolean {
  return pending.host === null || !pending.host.isConnected;
}

function sameTreePath(left: string, right: string): boolean {
  return left.replace(/\/$/, '') === right.replace(/\/$/, '');
}

type PendingCreateOutcome =
  | { readonly kind: 'created'; readonly path: string }
  | { readonly kind: 'refused' }
  | { readonly kind: 'unknown'; readonly message: string };

interface TypedRenameRow {
  readonly from: string;
  readonly shownAt: string;
}

function assertNeverCreateOutcome(outcome: never): never {
  throw new Error(`Unhandled create outcome: ${JSON.stringify(outcome)}`);
}

function endPendingCreate(pending: PendingCreate): void {
  pending.disposeListeners();
  pending.row.release();
}

function treeInputDestination(source: string, raw: string, placeholder: string | undefined) {
  const folder = source.endsWith('/');
  if (folder || placeholder !== source)
    return inlineDestination(folder ? treeDirectoryPathToFolderPath(source) : source, raw, folder);
  const result = normalizePathInput(raw, 'name');
  if (!result.ok) return result;
  return validateDestinationPath(
    namedPlaceholderDestination(source, source.slice(0, source.lastIndexOf('/') + 1) + result.path),
  );
}

function treeLeafName(treePath: string): string {
  return treePath.replace(/\/$/, '').split('/').pop() ?? '';
}

interface RenameTreePathsOutcome {
  readonly moved: readonly TreeMove[];
  readonly failure: {
    readonly message: ProseMessage;
    readonly offline: boolean;
    readonly unconfirmed: boolean;
  } | null;
  readonly brainLeft: boolean;
  readonly unconfirmed?: boolean;
}

interface DeleteOptions {
  readonly permanent: boolean;
}

type DeleteFailure = {
  readonly target: FileTreeTarget;
  readonly unconfirmed: boolean;
} & (
  | { readonly kind: 'refused'; readonly message: ProseMessage }
  | { readonly kind: 'thrown'; readonly error: unknown }
);

interface ServerDeletion {
  readonly brainLeft: boolean;
  readonly unconfirmed: boolean;
  readonly deleted: readonly FileTreeTarget[];
  readonly brain: string | null;
  readonly trashed: readonly TrashedItem[];
  readonly failure: DeleteFailure | null;
}

function refreshAfterUnconfirmedChange(): void {
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
}

function toastFileChangeFailure(
  failure: ProseMessage,
  unconfirmed: boolean,
  description?: ReactNode,
): void {
  const message = messageContent(failure);
  if (unconfirmed) {
    refreshAfterUnconfirmedChange();
    showUnconfirmedChange(message, description);
  } else {
    toast.show({ scope: 'brain', title: message, tone: 'error', description });
  }
}

interface FileTreeDeleteRequest {
  targets: FileTreeDeleteTarget[];
  askedWhileBusy: boolean;
}

interface WorkspaceInfo {
  contentDir: string;
  pathSeparator: '/' | '\\';
}

const DROPDOWN_FILE_TARGET_MENU_PRIMITIVES = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubContent: DropdownMenuSubContent,
  SubTrigger: DropdownMenuSubTrigger,
} satisfies FileTargetMenuPrimitives;

interface FileTreeMenuProps {
  item: ContextMenuItem;
  context: ContextMenuOpenContext;
  anyActionBusy: boolean;
  workspace: WorkspaceInfo | null;
  handoff: {
    readonly installStates: Record<HandoffTarget, InstallState>;
    readonly isElectronHost: boolean;
    readonly dispatch: (
      target: HandoffTarget,
      input: HandoffDispatchInput,
      options: HandoffDispatchOptions,
    ) => Promise<HandoffOutcome>;
  };
  model: PierreFileTreeModel;
  onStartCreating: (kind: 'file' | 'folder', parentDir: string) => void;
  onStartRenaming: (path: string) => void;
  onDuplicate: (target: FileTreeTarget) => void;
  onDelete: (targets: FileTreeTarget[]) => void;
  onExpandSubtree: (treePath: string) => void;
  onCollapseSubtree: (treePath: string) => void;
  folderTreePaths: readonly string[];
  isAsset: boolean;
  documents: readonly FileEntry[];
  rowStatus: FileRowStatus | undefined;
  unlistedUpload: boolean;
  syncedFolderActive: boolean;
}

function hashForTreeTarget(target: FileTreeTarget): string {
  switch (target.kind) {
    case 'folder':
      return hashFromFolderPath(target.path);
    case 'asset':
      return hashFromAssetPath(target.path);
    case 'file':
      return hashFromDocOrArtifactName(target.path);
  }
}

function syncedItemForTreeTarget(target: FileTreeTarget): CloudSyncedItem {
  switch (target.kind) {
    case 'folder':
      return { kind: 'folder', relPath: target.path };
    case 'asset':
      return { kind: 'asset', relPath: target.path };
    case 'file':
      return { kind: 'document', documentPath: target.path };
  }
}

function LocalOnlyTreeMenu({
  item,
  context,
}: {
  item: ContextMenuItem;
  context: ContextMenuOpenContext;
}) {
  const { t } = useLingui();
  const isFolder = item.kind === 'directory';
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const label = isFolder
    ? ((bridge ? revealInFileManagerLabel(bridge.platform) : null) ?? t`Show in folder`)
    : t`Open`;
  return (
    <FileTreeRowMenu onClose={() => context.close()} className="w-(--anchor-width) min-w-52">
      <DropdownMenuItem
        onClick={() => {
          context.close();
          void openLocalOnlyFile(relativePathForTreeItem(item));
        }}
      >
        <FolderOpen aria-hidden="true" />
        <span className="flex-1">{label}</span>
      </DropdownMenuItem>
    </FileTreeRowMenu>
  );
}

function FileTreeMenu({
  item,
  context,
  anyActionBusy,
  workspace,
  handoff,
  model,
  onStartCreating,
  onStartRenaming,
  onDuplicate,
  onDelete,
  onExpandSubtree,
  onCollapseSubtree,
  folderTreePaths,
  isAsset,
  documents,
  rowStatus,
  unlistedUpload,
  syncedFolderActive,
}: FileTreeMenuProps) {
  const { t } = useLingui();
  const fileOps = useFileOpsCapabilities();
  const waitsForSetup = useFileOpsWaitForSetup();
  const { canEdit } = useDocumentAccess();
  const deletesTo = useDeleteDestination();
  const target = treeItemToTarget(item, documents);
  const isFolder = item.kind === 'directory';
  const folderPath = isFolder ? treeDirectoryPathToFolderPath(item.path) : null;
  const selectedTreePaths = model.getSelectedPaths();
  const selectedDeleteTargets = selectedTreePaths.includes(target.treePath)
    ? selectedTreePathsToDeleteTargets(selectedTreePaths, documents)
    : [];
  const deleteTargets = selectedDeleteTargets.length > 1 ? selectedDeleteTargets : [target];
  const daemonUpload = rowStatus?.daemon;
  const relativePath = daemonUpload?.relPath ?? relativePathForTreeItem(item);
  let handoffInput: HandoffDispatchInput | null = null;
  if (isFolder) {
    handoffInput = buildFolderHandoffInput({ folderRelativePath: relativePath, workspace });
  } else if (!isAsset) {
    handoffInput = buildHandoffInput({ documentPath: item.path, workspace });
  }
  const closeForInlineSurface = () => context.close({ restoreFocus: false });
  const close = () => context.close();
  const cloud = useControlPlane().kind === 'cloud';
  const cloudWeb = cloud && getCloudBrain() === null;
  const mutationTargetKind = isAsset ? 'asset' : target.kind;
  const duplicateFileOp = fileOpForTarget('duplicate', mutationTargetKind);
  const link = findEntryByTreePath(target.treePath, documents)?.link;
  const isLink = link !== undefined;

  let subtreeFolderCount = 0;
  let subtreeExpandedCount = 0;
  if (isFolder) {
    const root = folderPathToTreeDirectoryPath(item.path);
    for (const candidate of folderTreePaths) {
      if (candidate === root || candidate.startsWith(root)) {
        subtreeFolderCount++;
        if (asDirectoryHandle(model.getItem(candidate))?.isExpanded()) {
          subtreeExpandedCount++;
        }
      }
    }
  }
  const showSubtreeExpandAll = isFolder && subtreeExpandedCount < subtreeFolderCount;
  const showSubtreeCollapseAll = isFolder && subtreeExpandedCount > 0;
  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const localFs = hasLocalFs();
  const revealHint = !workspace ? t`No workspace` : null;
  const revealLabel = bridge ? revealInFileManagerLabel(bridge.platform) : null;
  const revealAriaLabel = revealLabel && revealHint ? `${revealLabel}, ${revealHint}` : revealLabel;
  const offersSyncedReveal = syncedFolderActive && !localFs;

  function revealAction(): FileTargetMenuItemsProps['reveal'] {
    if (!bridge || revealLabel === null || daemonUpload) return undefined;
    if (localFs) {
      return {
        label: revealLabel,
        ariaLabel: revealAriaLabel ?? undefined,
        disabled: !workspace,
        hint: revealHint,
        onSelect: () => {
          if (!workspace) return;
          close();
          const full = joinBrainPath(workspace.contentDir, relativePath, workspace.pathSeparator);
          void bridge.shell.showItemInFolder(full);
        },
      };
    }
    if (!offersSyncedReveal) return undefined;
    return {
      label: revealLabel,
      onSelect: () => {
        close();
        void revealSyncedItem(syncedItemForTreeTarget(target));
      },
    };
  }

  function startRenaming() {
    closeForInlineSurface();
    onStartRenaming(item.path);
  }

  function deleteRow() {
    close();
    onDelete(deleteTargets);
  }
  const deleteAction =
    !canEdit || (daemonUpload !== undefined && unlistedUpload)
      ? undefined
      : mutationRowAction(fileOps, 'delete', mutationTargetKind, deleteRow);
  const deleteLabel = deleteActionLabel(deletesTo, deleteTargets.length);

  return (
    <FileTreeRowMenu onClose={close} className="w-(--anchor-width) min-w-52">
      {rowStatus?.states.map(
        (state) =>
          isReportableFileStatus(state) && (
            <FileStatusMenuSection
              key={state.kind}
              state={state}
              fileName={rowStatus.fileName}
              daemon={daemonUpload}
              revealLabel={revealLabel ?? t`Show in folder`}
              close={close}
            />
          ),
      )}
      <FileTargetMenuItems
        busy={anyActionBusy}
        primitives={DROPDOWN_FILE_TARGET_MENU_PRIMITIVES}
        folderCreate={
          isFolder && folderPath != null && (fileOps.createPage || fileOps.createFolder)
            ? {
                onNewFile: fileOps.createPage
                  ? () => {
                      closeForInlineSurface();
                      onStartCreating('file', folderPath);
                    }
                  : undefined,
                onNewFolder: fileOps.createFolder
                  ? () => {
                      closeForInlineSurface();
                      onStartCreating('folder', folderPath);
                    }
                  : undefined,
              }
            : undefined
        }
        reveal={revealAction()}
        openWithAi={
          isAsset || !localFs ? undefined : (
            <OpenInAgentContextSubmenu
              input={handoffInput}
              installStates={handoff.installStates}
              isElectronHost={handoff.isElectronHost}
              dispatch={handoff.dispatch}
              onBeforeLaunch={close}
              restoreFocus={context.restoreFocus}
            />
          )
        }
        copyFullPath={
          localFs
            ? {
                disabled: !workspace,
                onSelect: () => {
                  if (!workspace) return;
                  close();
                  const full = joinBrainPath(
                    workspace.contentDir,
                    relativePath,
                    workspace.pathSeparator,
                  );
                  copyFullPathWithToast(full);
                },
              }
            : undefined
        }
        onOpenInNewTab={
          cloudWeb && daemonUpload === undefined && !link?.unsupported
            ? () => {
                close();
                openHashHrefInNewTab(hashForTreeTarget(target));
              }
            : undefined
        }
        onCopyLink={
          cloud && daemonUpload === undefined
            ? () => {
                close();
                copyLinkForHash(hashForTreeTarget(target));
              }
            : undefined
        }
        onCopyRelativePath={() => {
          close();
          copyRelativePathWithToast(relativePath);
        }}
        folderTree={
          isFolder
            ? {
                onExpandAll: showSubtreeExpandAll
                  ? () => {
                      close();
                      onExpandSubtree(item.path);
                    }
                  : undefined,
                onCollapseAll: showSubtreeCollapseAll
                  ? () => {
                      close();
                      onCollapseSubtree(item.path);
                    }
                  : undefined,
              }
            : undefined
        }
        duplicate={
          !canEdit || isLink
            ? undefined
            : gatedRowAction(
                fileOps[duplicateFileOp] === true,
                duplicateFileOp,
                () => {
                  close();
                  onDuplicate(target);
                },
                waitsForSetup,
              )
        }
        rename={
          !canEdit || isLink
            ? undefined
            : mutationRowAction(fileOps, 'rename', mutationTargetKind, startRenaming)
        }
        delete={deleteAction && { ...deleteAction, label: deleteLabel }}
      />
    </FileTreeRowMenu>
  );
}
export interface FileTreeHandle {
  startCreating(kind: 'file' | 'folder', parentDir: string): void;
  expandAll(): void;
  collapseAll(): void;
  openSearch(): void;
  getFolderState(): { folderCount: number; expandedCount: number };
  isCreationTargetCleared(): boolean;
  subscribe(listener: () => void): () => void;
}

const SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL = { dirs: [] } as const;

interface PendingTreeMoves {
  readonly moves: readonly TreeMove[];
  readonly paths: readonly string[];
  readonly entries: readonly FileEntry[];
}

interface PendingTreeMovesBatch {
  current: PendingTreeMoves;
}

interface DropOperation {
  readonly sourcePath: string;
  readonly destinationTreePath: string;
}

interface UnconfirmedTreeMove {
  readonly move: TreeMove;
  readonly paths: readonly string[];
}

function pathsCoveredByTreeMoves(paths: readonly string[], moves: readonly TreeMove[]): string[] {
  return paths.filter((path) =>
    moves.some((move) =>
      move.from.endsWith('/') ? path.startsWith(move.from) : path === move.from,
    ),
  );
}

export function FileTree({ ref }: { ref?: Ref<FileTreeHandle | null> }) {
  const { t, i18n } = useLingui();
  const renameFailureMessage = (failure: { title: string; body: unknown }) => {
    const uploading = assetUploadingRefusalMessage(failure.body);
    if (uploading !== undefined) return uploading;
    const stranded = parseStrandedDocs(failure.body);
    if (stranded === null) return failure.title;
    const sample = stranded.docs.slice(0, 3);
    const names = sample.join(', ');
    const overflow = stranded.docs.length - sample.length;
    const assetPath = stranded.assetPath;
    const clause =
      overflow > 0
        ? t`The file is at ${assetPath}. These documents still link to it by its old path and need updating: ${names}, +${overflow} more`
        : t`The file is at ${assetPath}. These documents still link to it by its old path and need updating: ${names}`;
    return `${failure.title} ${clause}`;
  };
  const fileOps = useFileOpsCapabilities();
  const { canEdit } = useDocumentAccess();
  const syncedFolderActive = useSyncedFolderActive();
  const fileOpsRef = useRef(fileOps);
  const canEditRef = useRef(canEdit);
  useEffect(() => {
    fileOpsRef.current = fileOps;
    canEditRef.current = canEdit;
  }, [fileOps, canEdit]);
  const {
    activePath,
    activeTarget,
    isAutomaticSidebarActivation,
    isNewTabActive,
    openTabs,
    openTarget,
    poolEntries,
    prewarm,
    providerPool,
    reconcileLocalDraftDiscard,
    reconcileLocalDraftRename,
    reconcileLocalRemoval,
    reconcileLocalRename,
    tabMountKeys,
  } = useDocumentContext();
  const offlineStatus = useOfflineStatus();
  const pendingBrainId = usePresentedPendingBrain();
  const { notifySidebarFileSelected, cover: filesCover } = useFileSidebar();
  const { resolvedTheme } = useTheme();
  const pageList = usePageList();
  const { addPage, documentIndex, filePaths, pageMeta, pages } = pageList;
  const showHiddenFiles = useSettingValue('files.showHidden');
  const sidebarSort = {
    order: useSettingValue('files.sortOrder'),
    lexicographic: useSettingValue('files.nameOrder'),
    reverse: useSettingValue('files.sortReverse'),
  };
  const sidebarSortKey = directorySortSpecKey(sidebarSort);
  const previewTabsEnabled = useSettingValue('editor.previewTabs');
  const previewDisposition = previewOpenDisposition(previewTabsEnabled);
  const previewOpenOptions = {
    disposition: previewDisposition,
    consumeActiveNewTab: true,
  } satisfies OpenTargetOptions;
  const couldNotReachServerTitle = isCloudBrain()
    ? t`Can't reach the cloud. Files will load when you reconnect.`
    : t`Could not reach server`;
  const {
    documents: listedDocuments,
    setDocuments,
    transformDocuments,
    recordOptimisticAdd,
    reread,
    loading,
    error,
    setError,
    reconnecting,
    relaunchInFlight,
    truncatedShownCount,
    observeExpandedFolderPaths,
    ensureDirectoriesLoaded,
    loadMore,
    prefetchFolder,
    directoriesWithMore,
    loadingDirectories,
    setSearchActive,
    searchCoverage,
  } = useFileTreeListing({
    showHiddenFiles,
    sort: sidebarSort,
    messages: {
      fallbackErrorTitle: t`Failed to load documents`,
      couldNotReachServerTitle,
    },
  });
  const assetUploadStatuses = useAssetUploadStatuses();
  const waitingUploadPaths = useCloudUploadWaitingPaths();
  const retryingUploadPaths = useCloudUploadRetryingPaths();
  const uploadLimits = useUploadLimits();
  const settledUploadRows = useSettledAssetRows();
  const droppedUploadRows = useDroppedUploadRows();
  const pendingUploadVisibility = { showHiddenFiles };
  const pendingUploadRows = withPendingUploadRows(
    listedDocuments,
    assetUploadStatuses,
    waitingUploadPaths,
    pendingUploadVisibility,
    { settled: settledUploadRows, dropped: droppedUploadRows },
  );
  const pendingTreeCreates = usePendingTreeCreates();
  const pendingTreeRemovals = usePendingTreeRemovals();
  const { pendingPaths: pendingUploadPaths } = pendingUploadRows;
  const documentsBeforeRemovals = pendingUploadRows.documents;
  const { documents, pendingPaths: pendingCreatePaths } = withPendingTreeCreates(
    withoutPendingTreeRemovals(documentsBeforeRemovals, pendingTreeRemovals),
    pendingTreeCreates,
  );
  function navigationTargetForDocument(
    documentPath: string,
    size: number | null | undefined,
  ): ResolvedNavigationTarget {
    return (
      largeFileNavigationTarget(documentPath, size ?? pageMeta.get(documentPath)?.size) ?? {
        kind: 'doc',
        target: documentPath,
        documentPath,
      }
    );
  }
  const [renameHint, setRenameHint] = useState<RenameHint | null>(null);
  const [busyPlaces] = useState(treeBusyPlaces);
  const busySnapshot = useSyncExternalStore(
    busyPlaces.subscribe,
    busyPlaces.snapshot,
    busyPlaces.snapshot,
  );
  const pathsAwaitingCreate = treePathsAwaitingCreate(pendingTreeCreates).join('\n');
  useEffect(() => {
    if (pathsAwaitingCreate === '') return;
    const claim = busyPlaces.claim(pathsAwaitingCreate.split('\n'), { shown: false });
    return () => claim.release();
  }, [busyPlaces, pathsAwaitingCreate]);
  const pendingTreeMovesRef = useRef<readonly PendingTreeMovesBatch[]>([]);
  const unconfirmedTreeMovesRef = useRef<readonly UnconfirmedTreeMove[]>([]);
  const movedExpandedFoldersRef = useRef<ReadonlySet<string>>(new Set());
  const [deleteRequest, setDeleteRequest] = useState<FileTreeDeleteRequest | null>(null);
  const { conflicts: activeConflicts } = useConflicts();
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const deletesTo = useDeleteDestination();
  const localFiles = useLocalFilesConfirmed();
  const [creationDirCleared, setCreationDirCleared] = useState(false);
  const creationDirClearedRef = useRef(creationDirCleared);
  const handleListenersRef = useRef<Set<() => void>>(new Set());

  const documentsRef = useRef(documents);
  const documentsBeforeRemovalsRef = useRef(documentsBeforeRemovals);
  const stillUploadingPaths = stillUploadingTreePaths(
    pendingUploadRows,
    assetUploadStatuses,
    waitingUploadPaths,
  );
  const stillUploadingPathsRef = useRef(stillUploadingPaths);
  const withPendingRowsRef = useRef((entries: readonly FileEntry[]) => entries);
  const pendingCreatePathsRef = useRef(pendingCreatePaths);
  const openTabsRef = useRef(openTabs);
  const pageMetaRef = useRef(pageMeta);
  const documentIndexRef = useRef(documentIndex);
  const pendingExactFileSelectionRef = useRef<{ path: string; row: HTMLElement } | null>(null);
  function reportUnsupportedLink() {
    toast.show({
      title: t`This version of OpenKnowledge can't open this link.`,
      tone: 'error',
    });
  }
  function navigateWithPulse(
    target:
      | { kind: 'doc'; documentPath: string; size?: number; itemId?: string }
      | { kind: 'folder'; folderPath: string }
      | { kind: 'asset'; assetPath: string; entries?: readonly FileEntry[] },
    openingRow?: HTMLElement,
  ) {
    let editorPath: string | null = null;
    if (target.kind === 'doc') {
      const resolved = navigationTargetForDocument(target.documentPath, target.size);
      const itemId =
        target.itemId ??
        targetIdentity({ kind: 'file', path: target.documentPath }, documentsRef.current).id;
      openTarget(resolved, {
        ...previewOpenOptions,
        itemId,
        ...(openingRow !== undefined && openingRow === deepActiveElement()
          ? { fileTreeRow: openingRow }
          : {}),
      });
      pushHashWithoutNavigation(hashFromDocOrArtifactName(target.documentPath), previewDisposition);
      if (resolved.kind === 'doc') editorPath = resolved.documentPath;
    } else if (target.kind === 'folder') {
      const folderPath = folderPageThroughLinks(target.folderPath, documentsRef.current);
      const itemId = targetIdentity({ kind: 'folder', path: folderPath }, documentsRef.current).id;
      openTarget(
        { kind: 'folder', target: folderPath, folderPath },
        { ...previewOpenOptions, itemId },
      );
      pushHashWithoutNavigation(hashFromFolderPath(folderPath), previewDisposition);
    } else {
      const currentEntries = target.entries ?? documentsRef.current;
      const entry = currentEntries.find(
        (item): item is Extract<FileEntry, { kind: 'asset' }> =>
          isAssetEntry(item) && item.path === target.assetPath,
      );
      if (entry?.link?.unsupported) return reportUnsupportedLink();
      openTarget(
        {
          kind: 'asset',
          target: target.assetPath,
          assetPath: target.assetPath,
          mediaKind: entry?.mediaKind ?? null,
        },
        {
          ...previewOpenOptions,
          itemId: entry?.uploadState === undefined ? entryIdentity(entry).id : undefined,
        },
      );
      pushHashWithoutNavigation(hashFromAssetPath(target.assetPath), previewDisposition);
    }
    notifySidebarFileSelected(editorPath);
  }
  function activateTreePath(
    treePath: string,
    entries: readonly FileEntry[] = documents,
    openingRow?: HTMLElement,
  ): 'doc' | 'non-doc' | 'none' {
    if (isPendingCreatePath(treePath)) return 'none';
    if (localOnlyPathsRef.current.has(treePath)) {
      if (!treePath.endsWith('/')) void openLocalOnlyFile(treePath);
      return 'non-doc';
    }
    const action = resolveFileTreeSelectionAction(treePath, entries);
    if (action.kind === 'none') {
      if (action.reason === 'unsupported-link') reportUnsupportedLink();
      else console.debug('[FileTree] Dropped selection for unknown path:', treePath);
      return 'none';
    }
    if (action.kind === 'asset') {
      const row = findEntryByTreePath(treePath, entries);
      openTarget(
        {
          kind: 'asset',
          target: action.path,
          assetPath: action.path,
          mediaKind: action.mediaKind,
        },
        {
          ...previewOpenOptions,
          itemId:
            row && isAssetEntry(row) && row.uploadState === undefined
              ? entryIdentity(row).id
              : undefined,
        },
      );
      pushHashWithoutNavigation(action.hash, previewDisposition);
      notifySidebarFileSelected();
      return 'non-doc';
    }
    if (action.kind === 'folder') {
      navigateWithPulse({ kind: 'folder', folderPath: action.path });
      return 'non-doc';
    }
    const row = findEntryByTreePath(treePath, entries);
    const docEntry = row && isDocumentEntry(row) ? row : undefined;
    navigateWithPulse(
      {
        kind: 'doc',
        documentPath: action.path,
        itemId: entryIdentity(docEntry).id,
        size: docEntry?.size,
      },
      openingRow,
    );
    return 'doc';
  }
  const activePathRef = useRef(activePath);
  const assetTreePaths = new Set(
    documents.filter(isAssetEntry).map((entry) => fileEntryToTreePath(entry)),
  );
  const assetTreePathsRef = useRef(assetTreePaths);
  const localOnlyPaths = localOnlyTreePaths(documents);
  const localOnlyPathsRef = useRef(localOnlyPaths);
  const localOnlySignature = [...localOnlyPaths].sort().join('\0');
  const rowDecorationIndex = buildRowDecorationIndex(documents);
  const rowDecorationIndexRef = useRef(rowDecorationIndex);
  const offlineCandidates =
    pendingBrainId === null &&
    offlineStatus.cloud &&
    offlineStatus.connection === 'offline' &&
    offlineStatus.availability !== null
      ? offlineUnavailableTreePaths(
          listedDocuments,
          offlineStatus.availability,
          loadedPaths(poolEntries),
          pageList,
        )
      : NO_TREE_PATHS;
  const busyRows = new Set([
    ...loadingDirectories,
    ...[...busySnapshot.shown].flatMap((treePath) => [
      treePath,
      ...computeTreeAncestorPaths(treePath),
    ]),
  ]);
  const rowStatuses = fileStatusesByTreePath(pendingUploadRows, {
    daemonStatuses: assetUploadStatuses,
    waitingPaths: waitingUploadPaths,
    retryingPaths: retryingUploadPaths,
    busyPaths: busyRows,
    offlineUnavailable: offlineCandidates,
  });
  const activeAncestorTreePathsRef = useRef<string[]>([]);
  const collapsedActiveAncestorsRef = useRef<Set<string>>(new Set());
  const pinnedFolderClickRef = useRef<{ event: MouseEvent; path: string } | null>(null);
  const pendingCreateRef = useRef<PendingCreate | null>(null);
  const committingCreateRef = useRef<PendingCreate | null>(null);
  const [createAfterListing, setCreateAfterListing] = useState<{
    kind: 'file' | 'folder';
    parentDir: string;
  } | null>(null);
  const endNamingRef = useRef<(removedPath?: string) => void>(() => {});
  const pendingCreateTreePaths = () => [
    ...pendingCreatePathsRef.current,
    ...(pendingCreateRef.current === null ? [] : [pendingCreateRef.current.renamePath]),
    ...(committingCreateRef.current === null ? [] : [committingCreateRef.current.renamePath]),
  ];
  const isPendingCreatePath = (treePath: string) =>
    pendingCreateTreePaths().some((pending) => sameTreePath(pending, treePath));
  const isSettlingCreatePath = (treePath: string) =>
    isPendingCreatePath(treePath) &&
    (pendingCreateRef.current === null ||
      !sameTreePath(pendingCreateRef.current.renamePath, treePath));
  const isPendingCreateTarget = (target: FileTreeTarget) =>
    target.kind !== 'asset' &&
    pendingCreateTreePaths().some(
      (treePath) =>
        treePath.endsWith('/') === (target.kind === 'folder') &&
        stripTrailingSlash(treePath) === target.path,
    );
  const skipNextResetSignatureRef = useRef<string | null>(null);
  const hoveredPrewarmDocRef = useRef<string | null>(null);
  const mirroredSelectionPathRef = useRef<string | null>(null);
  const suppressSelectionRef = useRef(false);
  const sidebarDragInProgressRef = useRef(false);
  const sidebarDragClearTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const externalFileDropTargetRef = useRef<{ row: HTMLElement | null; root: HTMLElement | null }>({
    row: null,
    root: null,
  });
  const uploadExternalDropRef = useRef<(roots: readonly DroppedRoot[], parentDir: string) => void>(
    () => {},
  );
  const isLocalOnlyFolderRef = useRef<(folderPath: string) => boolean>(() => false);
  const copiedKeyboardTargetRef = useRef<FileTreeTarget | null>(null);
  const observeExpandedFolderPathsRef = useRef<(paths: readonly string[]) => void>(() => {});
  const sidebarSortRef = useRef(sidebarSort);
  const entryByTreePathRef = useRef<ReadonlyMap<string, FileEntry>>(new Map());
  const nestedParentsRef = useRef<NestedFileParents>(NO_NESTED_PARENTS);
  const [expandedNestPages, setExpandedNestPages] = useState<ReadonlySet<string>>(() => new Set());
  const fileTreeHostRef = useRef<HTMLDivElement | null>(null);
  const handleSelectionChangeRef = useRef<(selectedPaths: readonly string[]) => void>(() => {});
  const handleRenameRef = useRef<(event: FileTreeRenameEvent) => void>(() => {});
  const handleRenameErrorRef = useRef<(message: string) => void>((message) =>
    toast.show({ title: message, tone: 'error' }),
  );
  const handleDropCompleteRef = useRef<(event: FileTreeDropResult) => void>(() => {});
  const activeTargetRef = useRef(activeTarget);
  const [emptyExternalFileDropActive, setEmptyExternalFileDropActive] = useState(false);

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const shadowRoot = shadow;

    function clearSidebarDragInProgressSoon() {
      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
      }
      sidebarDragClearTimerRef.current = setTimeout(() => {
        sidebarDragInProgressRef.current = false;
        sidebarDragClearTimerRef.current = null;
        forgetSidebarDragPayload();
      }, 0);
    }

    function handleDragStart(event: Event) {
      if (!(event instanceof DragEvent)) return;
      const item = findTreeItemElement(event);
      const rawPath = item?.dataset.itemPath;
      if (!rawPath) return;

      const treePath =
        item.dataset.itemType === 'folder' ? folderPathToTreeDirectoryPath(rawPath) : rawPath;
      const payload = sidebarDragPayloadForTreePath(
        treePath,
        documentsRef.current,
        documentIndexRef.current,
        pageMetaRef.current,
      );
      if (!payload) return;

      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
        sidebarDragClearTimerRef.current = null;
      }
      sidebarDragInProgressRef.current = true;
      if (event.dataTransfer) writeSidebarDragPayload(event.dataTransfer, payload);
    }

    function finalizeSidebarDragStart(event: Event) {
      if (!(event instanceof DragEvent)) return;
      if (!hasSidebarDragType(event.dataTransfer)) return;
      if (event.defaultPrevented) {
        sidebarDragInProgressRef.current = false;
        forgetSidebarDragPayload();
        return;
      }
      if (event.dataTransfer) event.dataTransfer.effectAllowed = 'copyMove';
    }

    function resolveLocalSafeExternalFileDropTarget(event: DragEvent) {
      const target = resolveExternalFileDropTarget(event);
      if (!target) return null;
      return isLocalOnlyFolderRef.current(target.parentDir) ? null : target;
    }

    function handleExternalFileDragOver(event: Event) {
      if (!fileOpsRef.current.upload) {
        if (fileOpsWaitForSetup() && event instanceof DragEvent && isExternalFileDrag(event))
          event.preventDefault();
        return;
      }
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const target = resolveLocalSafeExternalFileDropTarget(event);
      if (!target) {
        clearExternalFileDropAffordance(externalFileDropTargetRef);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setExternalFileDropAffordance(externalFileDropTargetRef, target);
    }

    function handleExternalFileDragLeave(event: Event) {
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const related = event.relatedTarget;
      if (related instanceof Node && shadowRoot.contains(related)) return;
      clearExternalFileDropAffordance(externalFileDropTargetRef);
    }

    function handleExternalFileDrop(event: Event) {
      if (!fileOpsRef.current.upload) {
        event.preventDefault();
        if (fileOpsWaitForSetup() && event instanceof DragEvent && isExternalFileDrag(event))
          toast.show({ title: uploadsWhileSettingUpMessage(), tone: 'error' });
        return;
      }
      if (!(event instanceof DragEvent)) return;
      if (!isExternalFileDrag(event)) return;
      const target = resolveLocalSafeExternalFileDropTarget(event);
      const roots = event.dataTransfer ? captureExternalDrop(event.dataTransfer) : [];
      if (!target || roots.length === 0) {
        clearExternalFileDropAffordance(externalFileDropTargetRef);
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      clearExternalFileDropAffordance(externalFileDropTargetRef);
      uploadExternalDropRef.current(roots, target.parentDir);
    }

    shadow.addEventListener('dragstart', handleDragStart, { capture: true });
    shadow.addEventListener('dragstart', finalizeSidebarDragStart);
    shadow.addEventListener('dragover', handleExternalFileDragOver, { capture: true });
    shadow.addEventListener('dragleave', handleExternalFileDragLeave, { capture: true });
    shadow.addEventListener('drop', handleExternalFileDrop, { capture: true });
    shadow.addEventListener('dragend', clearSidebarDragInProgressSoon, { capture: true });
    window.addEventListener('drop', clearSidebarDragInProgressSoon, true);
    window.addEventListener('dragend', clearSidebarDragInProgressSoon, true);
    return () => {
      shadow.removeEventListener('dragstart', handleDragStart, { capture: true });
      shadow.removeEventListener('dragstart', finalizeSidebarDragStart);
      shadow.removeEventListener('dragover', handleExternalFileDragOver, { capture: true });
      shadow.removeEventListener('dragleave', handleExternalFileDragLeave, { capture: true });
      shadow.removeEventListener('drop', handleExternalFileDrop, { capture: true });
      shadow.removeEventListener('dragend', clearSidebarDragInProgressSoon, { capture: true });
      window.removeEventListener('drop', clearSidebarDragInProgressSoon, true);
      window.removeEventListener('dragend', clearSidebarDragInProgressSoon, true);
      clearExternalFileDropAffordance(externalFileDropTargetRef);
      if (sidebarDragClearTimerRef.current !== null) {
        clearTimeout(sidebarDragClearTimerRef.current);
        sidebarDragClearTimerRef.current = null;
        forgetSidebarDragPayload();
      }
      sidebarDragInProgressRef.current = false;
    };
  }, [documents.length, loading]);

  useEffect(() => () => forgetSidebarDragPayload(), []);

  const {
    selectedFilePath,
    selectedFolderPath,
    navigationPath: activeNavigationPath,
  } = resolveFileTreeSelection(activeTarget, isNewTabActive ? null : activePath, {
    isKnownDocument: (documentPath) =>
      pages.has(documentPath) ||
      (brainCapabilities().textDocuments === 'by-name' && filePaths.has(documentPath)),
  });
  const baseActiveTreeSelection: { treePath: string; selectionId: string } | null = selectedFilePath
    ? {
        treePath: treePathForDocument(selectedFilePath, documents),
        selectionId: docTabId(selectedFilePath),
      }
    : selectedFolderPath
      ? {
          treePath: folderPathToTreeDirectoryPath(selectedFolderPath),
          selectionId: folderTabId(selectedFolderPath),
        }
      : activeTarget?.kind === 'asset'
        ? { treePath: activeTarget.assetPath, selectionId: assetTabId(activeTarget.assetPath) }
        : null;
  const baseActiveTreePath = baseActiveTreeSelection?.treePath ?? null;
  const activeTreePath = creationDirCleared ? null : baseActiveTreePath;
  const activeSelectionId = baseActiveTreeSelection?.selectionId ?? null;

  const handoffInstallStates = useInstalledAgents().states;
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const handoff = {
    installStates: handoffInstallStates,
    isElectronHost: typeof window !== 'undefined' && window.okDesktop != null,
    dispatch: dispatchHandoff,
  };
  const isLinkRow = (path: string) => {
    const { linksByTreePath } = rowDecorationIndexRef.current;
    return linksByTreePath.has(path) || linksByTreePath.has(folderPathToTreeDirectoryPath(path));
  };
  const isRowRenameAvailable = (path: string) =>
    !isLinkRow(path) &&
    !rowActionsHeld(busyPlaces, [path]) &&
    !isSettlingCreatePath(path) &&
    !localOnlyPathsRef.current.has(path) &&
    fileOpsRef.current[
      fileOpForTarget('rename', assetTreePathsRef.current.has(path) ? 'asset' : 'file')
    ] === true;

  const [treeSearch, setTreeSearch] = useState({ open: false, typed: false, matches: 0 });
  const handleSearchChangeRef = useRef<(value: string | null) => void>(() => {});

  const [rowHeight] = useState(() => fileTreeRowHeight());
  const { model } = useFileTree({
    paths: [],
    sort: (left, right) =>
      compareFileTreeCandidates(
        left,
        right,
        entryByTreePathRef.current,
        sidebarSortRef.current,
        nestedParentsRef.current,
      ),
    initialExpansion: 'closed',
    search: true,
    searchBlurBehavior: isCloudBrain() ? 'retain-on-menu' : 'close',
    fileTreeSearchMode: 'hide-non-matches',
    onSearchChange: (value) => handleSearchChangeRef.current(value),
    initialVisibleRowCount: 18,
    stickyFolders: true,
    ...FILE_TREE_DENSITY_OPTIONS,
    itemHeight: rowHeight,
    icons: FILE_TREE_ICONS,
    unsafeCSS: FILE_TREE_UNSAFE_CSS,
    composition: fileTreeRowMenuComposition(),
    dragAndDrop: {
      canDrag: (paths) => paths.every(isRowRenameAvailable) && !paths.some(isPendingCreatePath),
      canDrop: (context) =>
        context.draggedPaths.every(isRowRenameAvailable) &&
        !busyPlaces.overlaps(
          context.draggedPaths.map((sourcePath) =>
            computeTreeDropDestinationPath(sourcePath, context.target),
          ),
        ) &&
        !context.draggedPaths.some(isPendingCreatePath) &&
        !isPendingCreatePath(context.target.directoryPath ?? '') &&
        !localOnlyPathsRef.current.has(context.target.directoryPath ?? ''),
      onDropComplete: (event) => handleDropCompleteRef.current(event),
      onDropError: (message) => {
        toast.show({ title: message, tone: 'error' });
      },
    },
    renaming: {
      canRename: (item) => {
        if (isLinkRow(item.path)) {
          toast.show({ title: linkOnlyDeletableMessage(), tone: 'error' });
          return false;
        }
        return (
          isRowRenameAvailable(item.path) &&
          !busyPlaces.overlaps([
            item.isFolder ? folderPathToTreeDirectoryPath(item.path) : item.path,
          ])
        );
      },
      onRename: (event) => handleRenameRef.current(event),
      onError: (message) => handleRenameErrorRef.current(message),
    },
    onSelectionChange: (selectedPaths) => handleSelectionChangeRef.current(selectedPaths),
    renderRowDecoration: ({ item }) => {
      const link = rowDecorationIndexRef.current.linksByTreePath.get(
        item.kind === 'file' ? item.path : folderPathToTreeDirectoryPath(item.path),
      );
      if (link) {
        const targetPath = link.target;
        if (link.unsupported)
          return {
            icon: LINK_DECORATION_ICON_ID,
            title: t`This version of OpenKnowledge can't open this link.`,
          };
        return link.broken
          ? { icon: BROKEN_LINK_DECORATION_ICON_ID, title: t`Broken symlink to ${targetPath}` }
          : { icon: LINK_DECORATION_ICON_ID, title: t`Symlink to ${targetPath}` };
      }
      if (item.kind === 'file') {
        const doc = rowDecorationIndexRef.current.docsByTreePath.get(item.path);
        if (doc?.isSymlink) {
          const targetPath = doc.targetPath;
          return {
            icon: LINK_DECORATION_ICON_ID,
            title: targetPath ? t`Symlink to ${targetPath}` : t`Symlink`,
          };
        }
        if (isAgentTreePath(item.path)) {
          return {
            icon: AGENT_DECORATION_ICON_ID,
            title: t`Agent configuration file`,
          };
        }
        return null;
      }
      const folder = rowDecorationIndexRef.current.foldersByTreeDirectoryPath.get(
        folderPathToTreeDirectoryPath(item.path),
      );
      if (folder?.isSymlink) {
        const targetPath = folder.targetPath;
        return {
          icon: LINK_DECORATION_ICON_ID,
          title: targetPath ? t`Symlink to ${targetPath}` : t`Symlink`,
        };
      }
      return null;
    },
  });

  function normalizeSelectionPath(treePath: string): string {
    const item = model.getItem(treePath) ?? model.getItem(folderPathToTreeDirectoryPath(treePath));
    if (item?.isDirectory()) {
      return folderPathToTreeDirectoryPath(treeDirectoryPathToFolderPath(item.getPath()));
    }
    return treePath;
  }

  const treePaths = documentsToTreePaths(documents);
  const nestsFiles = sidebarSort.order === 'folders_nests_files';
  const namesakeFilePaths: string[] = [];
  if (!nestsFiles) {
    const treePathSet = new Set(treePaths);
    for (const path of treePaths) {
      if (getFileExtension(path).toLowerCase() !== '.md' || assetTreePaths.has(path)) continue;
      const stem = path.slice(0, -3);
      if (treePathSet.has(stem) && !getFileExtension(stem)) namesakeFilePaths.push(stem);
    }
  }
  const namesakeFileSignature = treePathSignature(namesakeFilePaths);
  const fileLabel = t`File`;
  const nestedParents = nestsFiles ? nestedFileParents(treePaths) : NO_NESTED_PARENTS;
  const pinnedNestPages = pinnedNestPagesFor(nestedParents, [
    ...(baseActiveTreePath === null ? [] : [baseActiveTreePath]),
    ...pendingUploadPaths,
    ...stillUploadingPaths,
  ]);
  const pinnedNestPagesSignature = treePathSignature(pinnedNestPages);
  const pinnedNestPagesRef = useRef(pinnedNestPages);
  const shownNestPages = withNestPagesExpanded(expandedNestPages, pinnedNestPages);
  const shownNestPagesRef = useRef(shownNestPages);
  const nestedFiles = nestedFileView(nestsFiles ? treePaths : [], shownNestPages, nestedParents);
  const hiddenNestedFiles = treePathSignature(nestedFiles.hiddenPaths);
  const hiddenNestedFilesRef = useRef(hiddenNestedFiles);
  const modelTreePaths = nestsFiles ? nestedFiles.visiblePaths : treePaths;
  const treePathsSignature = treePathSignature(modelTreePaths);
  const treePathsRef = useRef(treePaths);
  const modelTreePathsRef = useRef(modelTreePaths);
  const entriesByTreePath = entryByTreePath(documents);
  const nestedRows: ReadonlyMap<string, NestedRowState> = nestsFiles
    ? nestedRowStates(nestedFiles, shownNestPages, (left, right) =>
        compareFileTreeCandidates(
          treePathSortCandidate(left),
          treePathSortCandidate(right),
          entriesByTreePath,
          sidebarSort,
          nestedFiles.parents,
        ),
      )
    : NO_NESTED_ROWS;
  const nestedRowsRef = useRef(nestedRows);
  const nestedRowsSignature = nestedRowStatesSignature(nestedRows);
  const visibleModelTreePaths = (paths: readonly string[]): readonly string[] =>
    sidebarSortRef.current.order === 'folders_nests_files'
      ? nestedFileView(paths, shownNestPagesRef.current).visiblePaths
      : paths;
  const folderTreePaths = collectTreeFolderPathsFromDocuments(documents);
  const folderTreePathsRef = useRef(folderTreePaths);

  const activeAncestorTreePaths = selectedFolderPath
    ? computeTreeAncestorPaths(folderPathToTreeDirectoryPath(selectedFolderPath)).slice(0, -1)
    : computeTreeAncestorPaths(activeTreePath ?? activeNavigationPath);
  const activeAncestorTreePathsSignature = activeAncestorTreePaths.join('\0');

  const treeExpansionOf = (folderPath: string): FolderExpansionState => {
    const item = asDirectoryHandle(model.getItem(folderPath));
    if (item === null) return 'absent';
    return item.isExpanded() ? 'expanded' : 'collapsed';
  };

  const pathsWithPendingTreeMoves = (paths: readonly string[]) => {
    const pending = pendingTreeMovesRef.current.map((batch) => batch.current);
    const unconfirmed = unconfirmedTreeMovesRef.current;
    return withPendingTreeMoves(
      [
        ...paths,
        ...pending.flatMap((batch) => batch.paths),
        ...unconfirmed.flatMap((kept) => kept.paths),
      ],
      [...pending.flatMap((batch) => batch.moves), ...unconfirmed.map((kept) => kept.move)],
    );
  };

  const collectExpandedFolderTreePaths = () => {
    const expanded = new Set<string>();
    for (const folderPath of pathsWithPendingTreeMoves(folderTreePathsRef.current).filter((path) =>
      path.endsWith('/'),
    )) {
      const item = asDirectoryHandle(model.getItem(folderPath));
      if (item?.isExpanded()) {
        expanded.add(folderPath);
      }
    }
    const carried = foldersStillCarried(
      movedExpandedFoldersRef.current,
      [...folderTreePathsRef.current, ...treePathsRef.current],
      treeExpansionOf,
    );
    if (carried.size !== movedExpandedFoldersRef.current.size)
      movedExpandedFoldersRef.current = carried;
    for (const folderPath of carried) expanded.add(folderPath);
    return expanded;
  };

  const expandedPathsForReset = (nextDocuments?: readonly FileEntry[]) => {
    const nextFolderPaths = new Set(
      pathsWithPendingTreeMoves(
        collectTreeFolderPathsFromDocuments(nextDocuments ?? documentsRef.current),
      ).filter((path) => path.endsWith('/')),
    );
    const expanded = collectExpandedFolderTreePaths();
    for (const ancestor of activeAncestorTreePathsRef.current) {
      if (collapsedActiveAncestorsRef.current.has(ancestor)) break;
      expanded.add(ancestor);
    }
    return [...expanded].filter(
      (path) => nextFolderPaths.has(path) && hasExpandedAncestry(path, expanded),
    );
  };

  const resetModelToDocuments = (nextDocuments?: readonly FileEntry[]) => {
    const shown = withPendingRowsRef.current(nextDocuments ?? documentsRef.current);
    model.resetPaths(
      pathsWithPendingTreeMoves(visibleModelTreePaths(documentsToTreePaths(shown))),
      { initialExpandedPaths: expandedPathsForReset(shown) },
    );
  };

  const clearPendingTreeMoves = (batch: PendingTreeMovesBatch) => {
    pendingTreeMovesRef.current = pendingTreeMovesRef.current.filter((other) => other !== batch);
  };

  const beginPendingTreeMoves = (moves: readonly TreeMove[]): PendingTreeMovesBatch => {
    movedExpandedFoldersRef.current = new Set([
      ...movedExpandedFoldersRef.current,
      ...expandedFoldersMovedBy(folderTreePathsRef.current, moves, treeExpansionOf),
    ]);
    const paths = pathsCoveredByTreeMoves(modelTreePathsRef.current, moves);
    const retainedPaths = new Set(paths);
    const batch: PendingTreeMovesBatch = {
      current: {
        moves,
        paths,
        entries: documentsRef.current.filter((entry) =>
          retainedPaths.has(fileEntryToTreePath(entry)),
        ),
      },
    };
    pendingTreeMovesRef.current = [...pendingTreeMovesRef.current, batch];
    return batch;
  };

  const treePathPlace = (treePath: string): PendingTreeRemoval =>
    treePath.endsWith('/')
      ? { kind: 'folder', path: treeDirectoryPathToFolderPath(treePath) }
      : { kind: 'file', path: treePath };

  const rereadParentsOf = (paths: readonly string[]) =>
    Promise.all(
      [...new Set(paths.map((path) => treeDirectoryPathToFolderPath(entryParentPath(path))))].map(
        (folderPath) => reread(folderPath),
      ),
    );

  const keepUnconfirmedTreeMove = (batch: PendingTreeMovesBatch, move: TreeMove) => {
    const kept: UnconfirmedTreeMove = {
      move,
      paths: pathsCoveredByTreeMoves(batch.current.paths, [move]),
    };
    unconfirmedTreeMovesRef.current = [...unconfirmedTreeMovesRef.current, kept];
    void rereadParentsOf([move.from, move.to]).then(() => {
      unconfirmedTreeMovesRef.current = unconfirmedTreeMovesRef.current.filter(
        (other) => other !== kept,
      );
      resetModelToDocuments();
    });
  };

  const settlePendingTreeMoves = (
    batch: PendingTreeMovesBatch,
    moved: readonly TreeMove[],
    aborted: boolean,
  ) => {
    const settled = aborted ? [] : moved;
    movedExpandedFoldersRef.current = foldersMovedBy(movedExpandedFoldersRef.current, settled);
    const pending = batch.current;
    const paths = pathsCoveredByTreeMoves(pending.paths, settled);
    const retainedPaths = new Set(paths);
    batch.current = {
      moves: settled,
      paths,
      entries: pending.entries.filter((entry) => retainedPaths.has(fileEntryToTreePath(entry))),
    };
  };

  const earlierWritesTouching = (places: readonly PendingTreeRemoval[], claim: BusyClaim) => {
    const trashing = trashesTouching(places);
    if (trashing === null) return claim.waitsFor;
    if (claim.waitsFor === null) return trashing;
    return Promise.all([trashing, claim.waitsFor]);
  };

  function startMoveProgress(total: number) {
    if (total < 2) return null;
    const announced = plural(total, { one: 'Moving # item', other: 'Moving # items' });
    const message = (moved: number) => (
      <>
        <span className="sr-only">{announced}</span>
        <span aria-hidden="true">
          {plural(total, { one: `Moving ${moved} of # item`, other: `Moving ${moved} of # items` })}
        </span>
      </>
    );
    const id = toast.show({ title: message(0), lifetime: { kind: 'loading' } });
    return {
      advance(moved: number) {
        toast.show({ title: message(moved), id, lifetime: { kind: 'loading' } });
      },
      succeed() {
        toast.show({
          title: plural(total, { one: 'Moved # item', other: 'Moved # items' }),
          tone: 'success',
          id,
        });
      },
      fail(message: string, moved: number, cause: 'refused' | 'unknown' | 'unconfirmed') {
        if (cause === 'unconfirmed') refreshAfterUnconfirmedChange();
        const description =
          cause === 'unconfirmed'
            ? moved === 0
              ? t`Nothing was moved, and one could not be confirmed. The rest stayed where they were.`
              : moved + 1 === total
                ? t`Moved ${moved} of ${total}. The last one could not be confirmed.`
                : t`Moved ${moved} of ${total}. One more could not be confirmed, and the rest stayed where they were.`
            : cause === 'unknown'
              ? t`Moved ${moved} of ${total} before the move stopped. Refresh to see where the rest are.`
              : moved === 0
                ? t`Nothing was moved.`
                : t`Moved ${moved} of ${total}. The rest stayed where they were.`;
        toast.show({
          title: message,
          tone: 'error',
          id,
          description,
          lifetime: { kind: 'until-closed' },
        });
      },
      cutShort(done: number, brain: string, unconfirmed: boolean) {
        toast.clear(id);
        toastCutShort('moved', done, total, brain, unconfirmed);
      },
      dismiss() {
        toast.clear(id);
      },
    };
  }

  const settleTypedRenameRow = (
    next: readonly FileEntry[],
    typed: TypedRenameRow,
    renamed: readonly RenamedDocMapping[],
    renamedAssets: readonly RenamedAssetMapping[],
  ): void => {
    const confirmedPath =
      renamed.find((entry) => entry.fromPath === typed.from)?.toPath ??
      renamedAssets.find((entry) => entry.fromPath === typed.from)?.toPath;
    if (confirmedPath === undefined || confirmedPath === typed.shownAt) return;
    if (model.getItem(typed.shownAt) == null) return;
    if (model.getItem(confirmedPath) == null) model.move(typed.shownAt, confirmedPath);
    resetModelToDocuments(next);
    model.focusPath(confirmedPath);
  };

  const markNextDocumentsAsApplied = (nextDocuments: readonly FileEntry[]) => {
    const nextPaths = documentsToTreePaths(withPendingRowsRef.current(nextDocuments));
    const skip = (signature: string | null) => {
      skipNextResetSignatureRef.current =
        signature === treePathSignature(modelTreePathsRef.current) ? null : signature;
    };
    if (sidebarSortRef.current.order !== 'folders_nests_files') {
      skip(treePathSignature(nextPaths));
      return;
    }
    const nextView = nestedFileView(nextPaths, shownNestPagesRef.current);
    skip(
      treePathSignature(nextView.hiddenPaths) === hiddenNestedFilesRef.current
        ? treePathSignature(nextView.visiblePaths)
        : null,
    );
  };

  const refusePendingUpload = (treePaths: readonly string[]): boolean => {
    if (!treePaths.some((treePath) => stillUploadingPathsRef.current.has(treePath))) return false;
    toast.show({ title: assetStillUploadingMessage(), tone: 'error' });
    return true;
  };

  const requestDelete = (requested: FileTreeTarget[]) => {
    const targets = requested.filter((target) => !isPendingCreateTarget(target));
    const skipped = requested.length - targets.length;
    if (skipped > 0)
      toast.show({
        title: plural(skipped, {
          one: '# item is still being created and was not deleted.',
          other: '# items are still being created and were not deleted.',
        }),
        tone: 'warning',
      });
    if (targets.length === 0) return;
    const assetPaths = targets.flatMap((target) => (target.kind === 'asset' ? [target.path] : []));
    if (refusePendingUpload(assetPaths)) return;
    setDeleteRequest({
      targets: targets.map((target) => {
        const identity = targetIdentity(
          canonicalizeAssetTargetForDelete(target, documentsRef.current),
          documentsBeforeRemovalsRef.current,
        );
        return identity.id === undefined && identity.symlinkId === undefined
          ? target
          : { ...target, identity };
      }),
      askedWhileBusy: busyPlaces.overlaps(targets.map(targetTreePath)),
    });
  };
  const requestDeleteRef = useRef(requestDelete);

  const isAssetTreePath = (treePath: string) => assetTreePathsRef.current.has(treePath);
  const isTextDocumentTreePath = (treePath: string) =>
    documentsRef.current.some(
      (entry) => isDocumentEntry(entry) && entry.docExt === '' && entry.documentPath === treePath,
    );

  const listsDocumentAtTreePath = (treePath: string) =>
    documentsRef.current.some(
      (entry) => isDocumentEntry(entry) && fileEntryToTreePath(entry) === treePath,
    );

  async function releaseAfterParentReread(row: { release(): void }, treePath: string) {
    await rereadParentsOf([treePath]);
    row.release();
  }

  function duplicatePlaceholderTreePath(target: FileTreeTarget): string {
    const sourceTreePath = targetTreePath(target);
    const name = treeLeafName(sourceTreePath);
    const placeholder = `${entryParentPath(sourceTreePath)}${t`${name} (duplicating…)`}`;
    return target.kind === 'folder' ? `${placeholder}/` : placeholder;
  }

  async function duplicateClaimedTarget(target: FileTreeTarget) {
    setError(null);
    const placeholderTreePath = duplicatePlaceholderTreePath(target);
    const placeholder = holdPendingTreeCreate(
      target.kind === 'folder' ? 'folder' : 'file',
      placeholderTreePath,
    );
    const settleUnconfirmed = () => {
      void releaseAfterParentReread(placeholder, placeholderTreePath);
    };
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const trashing = trashesTouching([target]);
    if (trashing !== null) {
      await trashing;
      if (signal.aborted) {
        placeholder.release();
        return;
      }
    }

    try {
      const res = await sendKeyedFileChange('duplicateItem', {
        body: {
          kind: target.kind,
          path: target.path,
          ...targetIdentity(target, documentsRef.current),
        },
        scope: requestScope,
      });
      const parsed = await parseServerResponse(res, t`Failed to duplicate path`);
      if (signal.aborted) {
        placeholder.release();
        return;
      }

      if (!parsed.ok) {
        const unconfirmed = writeOutcomeUnknown(res) || appliedBeforeFailing(parsed.body);
        if (unconfirmed) settleUnconfirmed();
        else placeholder.release();
        toastFileChangeFailure(parsed.title, unconfirmed);
        resetModelToDocuments();
        emitDocumentsChanged(['files']);
        return;
      }

      const answer = parseSuccessOrWarn(
        PublicDuplicatePathSuccessSchema,
        parsed.body,
        'duplicate-path',
        null,
      );
      if (answer === null) {
        const message = t`Duplicate succeeded but the sidebar may be out of date — refresh to resync`;
        toast.show({ title: message, tone: 'error' });
        setError(message);
        settleUnconfirmed();
        emitDocumentsChanged(['files', 'backlinks', 'graph']);
        resetModelToDocuments();
        return;
      }

      const kind = knownPathKind(answer.kind);
      if (kind === null) {
        settleUnconfirmed();
        emitDocumentsChanged(['files', 'backlinks', 'graph']);
        resetModelToDocuments();
        return;
      }

      placeholder.release();
      const success = { ...answer, kind };
      const nextDocumentsForDuplicate = transformDocuments((current) =>
        applyDuplicateToDocuments(current, target, success),
      );
      if (success.kind === 'file' && target.kind === 'file')
        addPage(success.path, pageExtensionOf(success.path));
      resetModelToDocuments(nextDocumentsForDuplicate);
      markNextDocumentsAsApplied(nextDocumentsForDuplicate);
      emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
      const copyTreePath =
        success.kind === 'folder' ? folderPathToTreeDirectoryPath(success.path) : success.path;
      recordFileOp({
        kind: 'create',
        label: treePathDisplayName(copyTreePath),
        place: { in: 'tree', items: [{ kind: success.kind, path: success.path }] },
      });

      if (success.path !== target.path) {
        if (success.kind === 'folder') {
          navigateWithPulse({ kind: 'folder', folderPath: success.path });
        } else if (success.kind === 'asset') {
          navigateWithPulse({
            kind: 'asset',
            assetPath: success.path,
            entries: nextDocumentsForDuplicate,
          });
        } else {
          navigateWithPulse({ kind: 'doc', documentPath: success.path });
        }
      }
      toast.show({
        title: success.kind === 'folder' ? t`Folder duplicated` : t`File duplicated`,
        tone: 'success',
        description: renderFilePath(success.path),
      });
    } catch (err) {
      if (signal.aborted) {
        placeholder.release();
        return;
      }
      console.warn('[FileTree] duplicate failed:', err);
      if (thrownWriteMayHaveApplied(err)) {
        settleUnconfirmed();
        toastFileChangeFailure(unconfirmedFileChangeGuidance(), true);
      } else {
        placeholder.release();
        toast.show({
          title: t`Could not duplicate item`,
          tone: 'error',
          description: resolveErrorMessage(err, String(err)),
        });
      }
      resetModelToDocuments();
    }
  }

  async function duplicateTarget(target: FileTreeTarget) {
    if (isPendingCreateTarget(target)) return;
    if (isLinkRow(targetTreePath(target))) {
      toast.show({ title: linkOnlyDeletableMessage(), tone: 'error' });
      return;
    }
    if (target.kind === 'asset' && listsDocumentAtTreePath(target.path)) return;
    if (fileOps[fileOpForTarget('duplicate', target.kind)] !== true) {
      toast.show({ title: duplicateUnavailableMessage(), tone: 'error' });
      return;
    }
    const sourceTreePath = targetTreePath(target);
    if (rowActionsHeld(busyPlaces, [sourceTreePath])) return;
    const claim = busyPlaces.claim([sourceTreePath]);
    await releaseWhenSettled(claim, duplicateClaimedTarget(target));
  }

  function handleDuplicateTarget(target: FileTreeTarget) {
    return finishBeforeUndo(duplicateTarget(target));
  }

  const handleDuplicateTargetRef = useRef(handleDuplicateTarget);
  useEffect(() => {
    handleDuplicateTargetRef.current = handleDuplicateTarget;
  });

  function recoverMarkdownRenameConflict(message: string): boolean {
    const bareDestinationPath = parseAlreadyExistsRenamePath(message);
    if (!bareDestinationPath || isPagePath(bareDestinationPath)) return false;

    const sourceTreePath = model.getFocusedPath() ?? model.getSelectedPaths()[0] ?? null;
    if (!sourceTreePath || sourceTreePath.endsWith('/') || isAssetTreePath(sourceTreePath)) {
      return false;
    }

    const sourceExtension = pageExtensionOf(sourceTreePath);
    if (sourceExtension === '') return false;

    const folderTreePath = folderPathToTreeDirectoryPath(bareDestinationPath);
    if (!folderTreePathsRef.current.includes(folderTreePath)) return false;

    const destinationTreePath = `${bareDestinationPath}${sourceExtension}`;
    if (treePathsRef.current.includes(destinationTreePath)) return false;

    const event = {
      sourcePath: sourceTreePath,
      destinationPath: destinationTreePath,
      isFolder: false,
    } satisfies FileTreeRenameEvent;

    void handleTreeRename(event);
    model.move(sourceTreePath, destinationTreePath);
    return true;
  }

  const renameInputFor = (renamePath: string) => {
    const input = fileTreeHostRef.current
      ?.querySelector(FILE_TREE_TAG_NAME)
      ?.shadowRoot?.querySelector<HTMLInputElement>('input[data-item-rename-input]');
    const rowPath = input?.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath;
    return input && rowPath?.replace(/\/$/, '') === renamePath.replace(/\/$/, '') ? input : null;
  };

  const dropPendingCreate = (pending: PendingCreate) => {
    if (pendingCreateRef.current === pending) pendingCreateRef.current = null;
    if (committingCreateRef.current === pending) committingCreateRef.current = null;
    endPendingCreate(pending);
  };

  const cancelPendingCreate = (pending: PendingCreate) => {
    dropPendingCreate(pending);
    if (model.getItem(pending.renamePath) === null) return;
    model.remove(pending.renamePath, pending.kind === 'folder' ? { recursive: true } : undefined);
  };

  function discardDraftOnThisDevice(documentPath: string): Promise<void> {
    return reconcileLocalDraftDiscard({
      tabIdsToClose: [docTabId(documentPath)],
      documentPathsToClear: [documentPath],
    });
  }

  useEffect(() => {
    return () => endNamingRef.current();
  }, []);

  useEffect(() => {
    if (!localFiles) return;
    let active = true;
    readShownLocalBrainFolder()
      .then((folder) => {
        if (!active || folder === undefined) return;
        setWorkspace(folder);
      })
      .catch((err) => {
        console.warn('[FileTree] reading the local project failed:', err);
      });
    return () => {
      active = false;
    };
  }, [localFiles]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: expandedPathsForReset reads refs; model + treePathsSignature are the reset triggers.
  useEffect(() => {
    if (skipNextResetSignatureRef.current === treePathsSignature) {
      skipNextResetSignatureRef.current = null;
      return;
    }
    model.resetPaths(pathsWithPendingTreeMoves(modelTreePathsRef.current), {
      initialExpandedPaths: expandedPathsForReset(),
    });
    refreshFileTreeSearch(model);
  }, [model, treePathsSignature]);

  useSelectionMirror(
    model,
    activeTreePath,
    activeAncestorTreePathsSignature,
    suppressSelectionRef,
    treePathsSignature,
    {
      activeSelectionId,
      isAutomaticSidebarActivation,
      trashConfirmationOpen: deleteRequest !== null,
      mirroredSelectionPathRef,
      ready: !loading,
      collapsedAncestorsRef: collapsedActiveAncestorsRef,
    },
  );

  // biome-ignore lint/correctness/useExhaustiveDependencies: setCreationDirCleared is a stable state setter; baseActiveTreePath is the sole trigger.
  useEffect(() => {
    setCreationDirCleared(false);
  }, [baseActiveTreePath]);

  useEffect(() => {
    creationDirClearedRef.current = creationDirCleared;
    for (const listener of handleListenersRef.current) listener();
  }, [creationDirCleared]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the serialized sort key is the re-sort trigger; resetModelToDocuments reads refs.
  useEffect(() => {
    resetModelToDocuments();
  }, [sidebarSortKey]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the ancestor signature is the trigger; the listing hook dedupes cached directories.
  useEffect(() => {
    ensureDirectoriesLoaded(activeAncestorTreePaths.map(treeDirectoryPathToFolderPath));
  }, [activeAncestorTreePathsSignature]);

  const pagingTailPaths = withHiddenTailsOnTheirPage(
    directoryPagingTailPaths(documents, directoriesWithMore, sidebarSort),
    nestedParents,
    shownNestPages,
  );
  const pagingTailPathsRef = useRef(pagingTailPaths);
  const loadMoreRef = useRef(loadMore);
  const prefetchFolderRef = useRef(prefetchFolder);
  useLayoutEffect(() => {
    pagingTailPathsRef.current = pagingTailPaths;
    loadMoreRef.current = loadMore;
    prefetchFolderRef.current = prefetchFolder;
  });

  const fileTreeMounted = !loading && documents.length > 0;

  useEffect(() => {
    handleSearchChangeRef.current = (value) => {
      setSearchActive(value !== null);
      const typed = value !== null && value.trim() !== '';
      setTreeSearch({
        open: value !== null,
        typed,
        matches: typed ? model.getSearchMatchingPaths().length : 0,
      });
    };
  });
  const searching = treeSearch.typed;
  const searchShowsNoRows = searching && treeSearch.matches === 0;
  const searchLoading = searching && searchCoverage === 'loading';
  const searchNotice =
    searching && searchCoverage === 'partial'
      ? t`Some folders are not loaded, so results can be incomplete. Use Search in the top bar.`
      : null;
  const searchStatusText = () => {
    if (searchLoading) return t`Searching all folders…`;
    return searchShowsNoRows && searchCoverage === 'complete' ? t`No files match` : null;
  };
  const searchStatus = searchStatusText();

  const searchLabel = t`Search files`;
  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (shadow) return keepFileTreeSearchInputLabeled(shadow, searchLabel);
  }, [fileTreeMounted, searchLabel]);

  const nestedFileRowsRef = useRef<{ readonly refresh: () => void } | null>(null);
  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const rows = watchNestedFileRows(shadow, () => nestedRowsRef.current);
    nestedFileRowsRef.current = rows;
    const handleNestedFileKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
      const target = event.composedPath()[0];
      if (!(target instanceof HTMLElement) || target.getAttribute('role') !== 'treeitem') return;
      const state = nestedRowsRef.current.get(target.dataset.itemPath ?? '');
      if (state?.kind === 'page' && (event.key === 'ArrowRight') !== state.expanded) {
        const pagePath = target.dataset.itemPath ?? '';
        const expand = event.key === 'ArrowRight';
        setExpandedNestPages((current) => withNestPageExpanded(current, pagePath, expand));
      } else if (state?.kind === 'nested' && event.key === 'ArrowLeft') {
        model.focusPath(state.page);
      } else {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
    };
    shadow.addEventListener('keydown', handleNestedFileKeyDown, { capture: true });
    return () => {
      shadow.removeEventListener('keydown', handleNestedFileKeyDown, { capture: true });
      rows.dispose();
      nestedFileRowsRef.current = null;
    };
  }, [fileTreeMounted, model]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands in for the row states the watcher reads through its ref.
  useEffect(() => {
    nestedFileRowsRef.current?.refresh();
  }, [nestedRowsSignature]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the signature stands in for the pinned pages, read through their ref.
  useEffect(() => {
    setExpandedNestPages((current) => withNestPagesExpanded(current, pinnedNestPagesRef.current));
  }, [pinnedNestPagesSignature]);

  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    return watchFolderPrefetchIntent(shadow, (folderTreePath) =>
      prefetchFolderRef.current(folderTreePath),
    );
  }, [fileTreeMounted]);

  useEffect(() => {
    if (!fileTreeMounted) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const focusArrivalRow = () =>
      takeFilesArrivalFocus(() => {
        const row = activeFileTreeRow(shadow);
        row?.focus({ preventScroll: true });
        return row !== null;
      });
    focusArrivalRow();
    const observer = new MutationObserver(focusArrivalRow);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['tabindex'],
    });
    return () => observer.disconnect();
  }, [fileTreeMounted]);

  useEffect(() => {
    if (loading || directoriesWithMore.size === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const requestRenderedTails = () => {
      const tails = pagingTailPathsRef.current;
      if (tails.size === 0) return;
      for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
        const directory = tails.get(row.dataset.itemPath ?? '');
        if (directory !== undefined) loadMoreRef.current(directory);
      }
    };
    requestRenderedTails();
    const observer = new MutationObserver(requestRenderedTails);
    observer.observe(shadow, { subtree: true, childList: true });
    return () => observer.disconnect();
  }, [loading, directoriesWithMore]);

  useEffect(() => {
    return model.subscribe(() => {
      if (model.isSearchOpen()) return;
      for (const ancestor of activeAncestorTreePathsRef.current) {
        const item = asDirectoryHandle(model.getItem(ancestor));
        if (item?.isExpanded()) {
          collapsedActiveAncestorsRef.current.delete(ancestor);
          continue;
        }
        const pinnedClick = pinnedFolderClickRef.current;
        if (item && pinnedClick?.path === ancestor && pinnedClick.event.eventPhase !== Event.NONE) {
          collapsedActiveAncestorsRef.current.add(ancestor);
        }
        if (collapsedActiveAncestorsRef.current.has(ancestor)) break;
        if (item) {
          item.expand();
        }
      }
    });
  }, [model]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the subscription reads the latest hook callback through its ref and only the Pierre model controls its lifetime.
  useEffect(() => {
    return model.subscribe(() => {
      observeExpandedFolderPathsRef.current([...collectExpandedFolderTreePaths()]);
    });
  }, [model]);

  useEffect(() => {
    return model.onMutation('remove', (event) => endNamingRef.current(event.path));
  }, [model]);

  const beginLocalRenameFocus = (
    sourceTreePath: string | null,
    isFolder: boolean,
    claim: BusyClaim,
  ): number | null => {
    const active = activePathRef.current;
    const fromDocumentPath =
      sourceTreePath === null
        ? null
        : isFolder
          ? active?.startsWith(`${treeDirectoryPathToFolderPath(sourceTreePath)}/`)
            ? active
            : null
          : sourceTreePath;
    if (active && fromDocumentPath === active) return beginExplicitRenameFocus(active);
    if (!busyPlaces.othersThan(claim)) cancelRenameFocusIntent();
    return null;
  };

  async function folderDocumentLocations(
    scope: BrainRequestScope,
    folders: readonly string[],
  ): Promise<Map<string, string | null>> {
    const locations = new Map<string, string | null>();
    const local =
      providerPool === null
        ? new Map<string, string | null>()
        : await providerPool.localDocumentIds(folders);
    if (scope.signal.aborted) return locations;
    const inside = (name: string) => folders.some((folder) => name.startsWith(`${folder}/`));
    const candidates = new Set(local.keys());
    for (const tabId of openTabsRef.current) {
      const tab = parseEditorTabId(tabId);
      if (tab.kind === 'doc') candidates.add(tab.documentPath);
    }
    const rows = new Map<string, string>();
    for (const entry of documentsBeforeRemovals) {
      if (!isDocumentEntry(entry) || !candidates.has(entry.documentPath)) continue;
      const { id } = entryIdentity(entry);
      if (id !== undefined) rows.set(entry.documentPath, id);
    }
    const keys = new Map<string, string>();
    for (const name of candidates) {
      if (!inside(name)) continue;
      const recorded = local.get(name);
      const listed = rows.get(name) ?? pageMeta.get(name)?.docId;
      if (
        recorded === null ||
        (recorded !== undefined && listed !== undefined && recorded !== listed)
      )
        continue;
      const id = recorded ?? listed;
      if (id !== undefined) keys.set(name, tabItemKey(docTabId(name), id));
    }
    if (keys.size === 0) return locations;
    try {
      const { listed } = await fetchDocumentListShared({ fresh: true, scope });
      if (scope.signal.aborted || listed === null) return locations;
      const current = listedTabItems(listed.entries);
      for (const [name, key] of keys) {
        if (!current.byAddress.has(docTabId(name)))
          locations.set(name, current.byKey.get(key) ?? null);
      }
    } catch (error) {
      if (!scope.signal.aborted)
        console.warn('[FileTree] checking changed documents failed', error);
    }
    return locations;
  }

  const applyRenamedDocuments = async (
    scope: BrainRequestScope,
    renamed: RenamedDocMapping[],
    renamedFolders: RenamedFolderMapping[] = [],
    renamedAssets: RenamedAssetMapping[] = [],
    activeBeforeRename?: {
      documentPath: string | null;
      folderPath: string | null;
      assetPath: string | null;
    },
    typedRow: TypedRenameRow | undefined = undefined,
    resyncModel = false,
    draftsMovedOnThisDevice = false,
    renameFocusGeneration: number | null = null,
  ) => {
    if (renamedFolders.length > 0) {
      const locations = await folderDocumentLocations(
        scope,
        renamedFolders.map(({ fromPath }) => fromPath),
      );
      if (scope.signal.aborted) return;
      for (const [fromPath, toPath] of locations) {
        if (toPath === remapPathForFolderRenames(fromPath, renamedFolders))
          renamed.push({ fromPath, toPath });
      }
    }
    const currentActivePath = activeBeforeRename?.documentPath ?? activePathRef.current;
    const docToAssetRenames = new Map<string, string>();
    const assetToDocRenames = new Map<string, string>();
    for (const entry of documentsRef.current) {
      if (isDocumentEntry(entry)) {
        const assetPath = renamedAssets.find(
          (renamedAsset) => renamedAsset.fromPath === entry.documentPath,
        )?.toPath;
        if (assetPath) docToAssetRenames.set(entry.documentPath, assetPath);
        continue;
      }
      if (isAssetEntry(entry)) {
        const docPath = renamedAssets.find(
          (renamedAsset) => renamedAsset.fromPath === entry.path,
        )?.toPath;
        if (docPath && isPagePath(docPath)) assetToDocRenames.set(entry.path, docPath);
      }
    }
    const activeDocToAssetPath = currentActivePath
      ? (docToAssetRenames.get(currentActivePath) ?? null)
      : null;
    const currentActiveFolderPath =
      activeBeforeRename?.folderPath ??
      (activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null);
    const nextActiveFolderPath = currentActiveFolderPath
      ? remapPathForFolderRenames(currentActiveFolderPath, renamedFolders)
      : null;
    const currentActiveAssetPath =
      activeBeforeRename?.assetPath ??
      (activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null);
    const activeAssetToDoc = currentActiveAssetPath
      ? (assetToDocRenames.get(currentActiveAssetPath) ?? null)
      : null;
    const nextActivePath = activeDocToAssetPath
      ? null
      : (activeAssetToDoc ?? remapActivePath(currentActivePath, renamed));
    const nextActiveAssetPath =
      activeDocToAssetPath ??
      (currentActiveAssetPath
        ? activeAssetToDoc
          ? null
          : (renamedAssets.find((entry) => entry.fromPath === currentActiveAssetPath)?.toPath ??
            remapPathForFolderRenames(currentActiveAssetPath, renamedFolders))
        : null);

    resolveExplicitRenameFocus(renamed, renameFocusGeneration);
    if (!draftsMovedOnThisDevice)
      await reconcileLocalRename({
        renamed,
        renamedFolders,
        renamedAssets,
        additionalRemovedPaths: [...docToAssetRenames.keys()],
      });
    for (const path of [...renamed.map((entry) => entry.toPath), ...assetToDocRenames.values()])
      addPage(path, pageExtensionOf(path));

    let nextDocumentsForRename: FileEntry[] | null = null;
    setDocuments((current) => {
      const retained = pendingTreeMovesRef.current.flatMap((batch) => batch.current.entries);
      const retainedPaths = new Set(retained.map(fileEntryToTreePath));
      const confirmed = applyRenameToDocuments(
        [...retained],
        renamed,
        renamedFolders,
        renamedAssets,
      ).filter((entry) => !retainedPaths.has(fileEntryToTreePath(entry)));
      const next = upsertDirectoryEntries(
        confirmed,
        applyRenameToDocuments(current, renamed, renamedFolders, renamedAssets),
      );
      nextDocumentsForRename = next;
      if (typedRow !== undefined) settleTypedRenameRow(next, typedRow, renamed, renamedAssets);
      if (resyncModel) resetModelToDocuments(next);
      markNextDocumentsAsApplied(next);
      return next;
    });

    if (
      currentActiveFolderPath &&
      nextActiveFolderPath &&
      nextActiveFolderPath !== currentActiveFolderPath
    ) {
      navigateWithPulse({ kind: 'folder', folderPath: nextActiveFolderPath });
    } else if (nextActivePath && nextActivePath !== currentActivePath) {
      navigateWithPulse({ kind: 'doc', documentPath: nextActivePath });
    } else if (
      nextActiveAssetPath &&
      (activeDocToAssetPath || nextActiveAssetPath !== currentActiveAssetPath)
    ) {
      navigateWithPulse({
        kind: 'asset',
        assetPath: nextActiveAssetPath,
        entries: nextDocumentsForRename ?? documentsRef.current,
      });
    }
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
  };

  const renamePathPayload = (move: TreeMove) => {
    const source = findEntryByTreePath(move.from, documentsRef.current);
    return { ...renamePathFields(move, source), ...entryIdentity(source) };
  };

  const renamePathFields = ({ from, to }: TreeMove, source: FileEntry | undefined) => {
    if (from.endsWith('/')) {
      return {
        kind: 'folder' as const,
        fromPath: treeDirectoryPathToFolderPath(from),
        toPath: treeDirectoryPathToFolderPath(to),
      };
    }
    if (isTextDocumentTreePath(from) && isTextDocumentName(to)) {
      return { kind: 'file' as const, fromPath: from, toPath: to };
    }
    const sourceIsDocument = source !== undefined && isDocumentEntry(source);
    if (isAssetTreePath(from) || (!sourceIsDocument && !isPagePath(to))) {
      return { kind: 'asset' as const, fromPath: from, toPath: to };
    }
    return { kind: 'file' as const, fromPath: from, toPath: to };
  };

  const pageToStoredFileRefusal = ({ from, to }: TreeMove): string | null => {
    const source = findEntryByTreePath(from, documentsRef.current);
    if (source === undefined || !isDocumentEntry(source) || source.docExt === '') return null;
    if (isDocumentName(to)) return null;
    return t`${from} is a page, so it can’t be renamed to ${to}, which would make it a stored file. Nothing was renamed. Choose a name with a page extension, or with a code, config, text or diagram extension to turn it into a text document.`;
  };

  async function renameTreePaths(
    moves: readonly TreeMove[],
    {
      claim,
      resyncModel = false,
      shownAt,
    }: { readonly claim: BusyClaim; readonly resyncModel?: boolean; readonly shownAt?: string },
  ): Promise<RenameTreePathsOutcome> {
    const activeBeforeRename = {
      documentPath: activePathRef.current,
      folderPath:
        activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null,
      assetPath:
        activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null,
    };
    const [first] = moves;
    const renameFocusGeneration = beginLocalRenameFocus(
      first?.from ?? null,
      first?.from.endsWith('/') === true,
      claim,
    );
    const moved: TreeMove[] = [];
    const renamed: RenamedDocMapping[] = [];
    const renamedAssets: RenamedAssetMapping[] = [];
    const renamedFolders: RenamedFolderMapping[] = [];
    let failure: RenameTreePathsOutcome['failure'] = null;
    let draftsOnThisDevice = false;
    let renameUnconfirmed = false;
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const pendingBrain = presentedPendingBrain();
    const pendingMoves = beginPendingTreeMoves(moves);
    const earlier = earlierWritesTouching(
      moves.flatMap((move) => [move.from, move.to]).map(treePathPlace),
      claim,
    );
    if (earlier !== null) await earlier;
    try {
      for (const move of moves) {
        if (signal.aborted) break;
        const payload = renamePathPayload(move);
        const draft =
          pendingBrain === null
            ? null
            : await renamePendingDraftPath(pendingBrain, payload, reconcileLocalDraftRename);
        if (draft?.kind === 'refused') {
          failure = { message: draft.message, offline: false, unconfirmed: false };
          break;
        }
        if (draft?.kind === 'renamed') {
          if (draft.warning !== undefined) toast.show({ title: draft.warning, tone: 'warning' });
          draftsOnThisDevice = true;
          renamed.push(...draft.renamed);
          moved.push(move);
          continue;
        }
        const refusal = pageToStoredFileRefusal(move);
        if (refusal !== null) {
          failure = { message: refusal, offline: false, unconfirmed: false };
          break;
        }
        const res = await sendKeyedFileChange('moveItem', {
          body: payload,
          scope: requestScope,
        });
        const parsed = await parseServerResponse(res, t`Failed to rename path`);
        if (!parsed.ok) {
          failure = {
            message: renameFailureMessage(parsed),
            offline: false,
            unconfirmed: writeOutcomeUnknown(res) || appliedBeforeFailing(parsed.body),
          };
          break;
        }
        const success = parseSuccessOrWarn(RenamePathReceiptSchema, parsed.body, 'rename-path', {
          renamed: [],
          renamedAssets: [],
          rewrittenDocs: [],
          skippedDocs: [],
          linksNotRewritten: null,
        });
        if (!signal.aborted)
          recordRenameLinkRepair({
            fromPath: payload.fromPath,
            toPath: payload.toPath,
            result: success,
          });
        renamed.push(...success.renamed);
        renamedAssets.push(...success.renamedAssets);
        if (payload.kind === 'folder') {
          renamedFolders.push({ fromPath: payload.fromPath, toPath: payload.toPath });
        }
        moved.push(move);
      }
    } catch (err) {
      if (signal.aborted) renameUnconfirmed = cutInFlight(err);
      else {
        console.warn('[FileTree] rename failed:', err);
        failure = thrownWriteMayHaveApplied(err)
          ? { message: unconfirmedFileChangeGuidance(), offline: false, unconfirmed: true }
          : { message: t`Network error — please try again`, offline: true, unconfirmed: false };
      }
    }
    const unconfirmedMove = failure?.unconfirmed === true ? moves[moved.length] : undefined;
    if (unconfirmedMove !== undefined && !signal.aborted)
      keepUnconfirmedTreeMove(pendingMoves, unconfirmedMove);
    settlePendingTreeMoves(
      pendingMoves,
      treeMovesToConfirmedPaths(moved, renamed, renamedAssets),
      signal.aborted,
    );
    if (signal.aborted) {
      clearPendingTreeMoves(pendingMoves);
      return { moved, failure: null, brainLeft: true, unconfirmed: renameUnconfirmed };
    }
    if (failure !== null) {
      cancelRenameFocusIntent(renameFocusGeneration);
      resetModelToDocuments();
    }
    if (moved.length === 0) {
      clearPendingTreeMoves(pendingMoves);
      return { moved, failure, brainLeft: false };
    }
    try {
      await applyRenamedDocuments(
        requestScope,
        renamed,
        renamedFolders,
        renamedAssets,
        activeBeforeRename,
        shownAt === undefined || first === undefined ? undefined : { from: first.from, shownAt },
        resyncModel,
        draftsOnThisDevice,
        renameFocusGeneration,
      );
    } catch (reconcileErr) {
      cancelRenameFocusIntent(renameFocusGeneration);
      console.warn('[FileTree] post-rename reconciliation failed', {
        err: reconcileErr,
        moveCount: moved.length,
        renamedCount: renamed.length,
        renamedAssetCount: renamedAssets.length,
      });
      toast.show({
        title: t`Rename succeeded but the sidebar may be out of date — refresh to resync`,
        tone: 'error',
      });
    }
    clearPendingTreeMoves(pendingMoves);
    return { moved, failure, brainLeft: signal.aborted };
  }

  function reportNamingFailure(failure: NonNullable<RenameTreePathsOutcome['failure']>) {
    if (failure.offline) setError(messageText(failure.message));
    toastFileChangeFailure(failure.message, failure.unconfirmed);
  }

  async function sendCreatePage(
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome> {
    const result = await createPageRequest({ path: treePath }, scope);
    if (result.ok) return { kind: 'created', path: result.path };
    if (result.error.kind === 'http') {
      if (!scope.signal.aborted) showCreatePageError(result.error);
      return { kind: 'refused' };
    }
    return { kind: 'unknown', message: createPageErrorMessage(result.error) };
  }

  function unconfirmedCreateCopy(kind: PendingCreate['kind']): string {
    return kind === 'file'
      ? createPageErrorMessage({ kind: 'unconfirmed' })
      : t`Your folder may already be created. Check Files before trying again.`;
  }

  async function sendCreateFolder(
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome> {
    let res: Response;
    let parsed: Awaited<ReturnType<typeof parseServerResponse>>;
    try {
      res = await sendKeyedFileChange('createFolder', {
        body: { path: treeDirectoryPathToFolderPath(treePath) },
        scope,
      });
      parsed = await parseServerResponse(res, t`Failed to create folder`);
    } catch (err) {
      console.warn('[FileTree] create folder failed:', err);
      return { kind: 'unknown', message: createPageErrorMessage({ kind: 'network' }) };
    }
    if (!parsed.ok && !writeOutcomeUnknown(res) && !appliedBeforeFailing(parsed.body)) {
      if (!scope.signal.aborted) toast.show({ title: parsed.title, tone: 'error' });
      return { kind: 'refused' };
    }
    const success = parsed.ok
      ? parseSuccessOrWarn(CreateFolderSuccessSchema, parsed.body, 'create-folder', null)
      : null;
    return success === null
      ? { kind: 'unknown', message: unconfirmedCreateCopy('folder') }
      : { kind: 'created', path: success.path };
  }

  function showCreatedFolder(folderPath: string) {
    const newFolderEntry: FileEntry = {
      kind: 'folder',
      path: folderPath,
      modified: new Date().toISOString(),
      size: 0,
    };
    setDocuments((current) => {
      if (current.some((entry) => isFolderEntry(entry) && entry.path === folderPath)) {
        return current;
      }
      const next = [...current, newFolderEntry];
      markNextDocumentsAsApplied(next);
      recordOptimisticAdd(newFolderEntry);
      return next;
    });
    emitDocumentsChanged(['files'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
    navigateWithPulse({ kind: 'folder', folderPath });
  }

  function nameCreatedItem(pending: PendingCreate, ifFieldUnavailable: 'create' | 'withdraw') {
    pendingCreateRef.current = pending;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Enter' || isNativeImeCompositionKey(event) || isOverlayLayerOpen()) return;
      if (pendingCreateRef.current !== pending) return;
      const input = renameInputFor(pending.renamePath);
      if (!input || event.composedPath()[0] !== input) return;
      const name = normalizePathInput(input.value, 'name', pending.kind);
      if (!name.ok || name.path !== treeLeafName(pending.renamePath)) return;
      void finishBeforeUndo(commitPendingCreate(pending, pending.renamePath));
    };
    let fieldShown = false;
    const showField = (input: HTMLInputElement) => {
      if (fieldShown) return;
      fieldShown = true;
      const root = input.getRootNode();
      if (root instanceof ShadowRoot && root.activeElement !== input) input.focus();
    };
    const watchField = new MutationObserver(() => {
      if (pendingCreateRef.current !== pending) return;
      const input = renameInputFor(pending.renamePath);
      if (input) showField(input);
      else if (fieldShown) cancelPendingCreate(pending);
    });
    let watching = false;
    pending.watchField = () => {
      const treeRoot = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
      if (watching || !treeRoot) return;
      watching = true;
      watchField.observe(treeRoot, { childList: true, subtree: true });
      const input = renameInputFor(pending.renamePath);
      if (input) showField(input);
    };
    pending.watchField();
    document.addEventListener('keydown', handleKeyDown, true);
    pending.disposeListeners = () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      watchField.disconnect();
      pending.watchField = () => {};
    };
    if (model.getItem(pending.renamePath) === null) model.add(pending.renamePath);
    if (model.startRenaming(pending.renamePath, { removeIfCanceled: true }) !== false) return;
    if (ifFieldUnavailable === 'withdraw') cancelPendingCreate(pending);
    else void finishBeforeUndo(commitPendingCreate(pending, pending.renamePath));
  }

  async function sendPendingCreate(
    pending: PendingCreate,
    treePath: string,
    scope: BrainRequestScope,
  ): Promise<PendingCreateOutcome | null> {
    try {
      return pending.kind === 'file'
        ? await sendCreatePage(treePath, scope)
        : await sendCreateFolder(treePath, scope);
    } catch (err) {
      if (scope.signal.aborted) return null;
      console.warn('[FileTree] create failed:', err);
      return { kind: 'unknown', message: unconfirmedCreateCopy(pending.kind) };
    }
  }

  async function settleUnknownCreate(pending: PendingCreate, treePath: string, message: string) {
    showUnconfirmedChange(message);
    if (treeGone(pending)) pending.row.release();
    else await releaseAfterParentReread(pending.row, treePath);
  }

  async function sendPendingCreateAfterEarlierWrites(
    pending: PendingCreate,
    treePath: string,
    scope: BrainRequestScope,
    claim: BusyClaim,
  ): Promise<PendingCreateOutcome | null> {
    const earlier = earlierWritesTouching([treePathPlace(treePath)], claim);
    if (earlier !== null) await earlier;
    return scope.signal.aborted ? null : sendPendingCreate(pending, treePath, scope);
  }

  async function commitPendingCreate(pending: PendingCreate, treePath: string) {
    if (pendingCreateRef.current === pending) pendingCreateRef.current = null;
    committingCreateRef.current = pending;
    pending.disposeListeners();
    pending.renamePath = treePath;
    pending.row.moveTo(treePath);
    setError(null);
    const claim = busyPlaces.claim([treePath]);
    const scope = takeBrainRequestScope();
    const outcome = await releaseWhenSettled(
      claim,
      sendPendingCreateAfterEarlierWrites(pending, treePath, scope, claim),
    );
    if (committingCreateRef.current === pending) committingCreateRef.current = null;
    if (outcome === null || scope.signal.aborted) {
      pending.row.release();
      return;
    }
    switch (outcome.kind) {
      case 'created': {
        if (pending.kind === 'file') {
          const fromPath = activePathRef.current ?? outcome.path;
          beginExplicitRenameFocus(fromPath, isPagePath(outcome.path) ? 'wysiwyg' : 'text');
          resolveExplicitRenameFocus([{ fromPath, toPath: outcome.path }]);
          showCreatedDocument(outcome.path);
        } else {
          showCreatedFolder(outcome.path);
        }
        pending.row.release();
        const createdTreePath =
          pending.kind === 'file' ? outcome.path : folderPathToTreeDirectoryPath(outcome.path);
        recordFileOp({
          kind: 'create',
          label: treePathDisplayName(createdTreePath),
          place: { in: 'tree', items: [{ kind: pending.kind, path: outcome.path }] },
        });
        return;
      }
      case 'refused':
        if (treeGone(pending)) pending.row.release();
        else nameCreatedItem(pending, 'withdraw');
        return;
      case 'unknown':
        void settleUnknownCreate(pending, treePath, outcome.message);
        return;
      default:
        assertNeverCreateOutcome(outcome);
    }
  }

  function renameSourceTreePath(event: FileTreeRenameEvent): string {
    return event.isFolder ? folderPathToTreeDirectoryPath(event.sourcePath) : event.sourcePath;
  }

  function renameTreeMove(event: FileTreeRenameEvent): TreeMove {
    const requestedPath = event.destinationPath;
    return {
      from: renameSourceTreePath(event),
      to: event.isFolder ? folderPathToTreeDirectoryPath(requestedPath) : requestedPath,
    };
  }

  async function renameFromTree(event: FileTreeRenameEvent, projectedDestination?: string) {
    if (!event.isFolder && refusePendingUpload([event.sourcePath])) {
      await Promise.resolve();
      resetModelToDocuments();
      return;
    }
    const sourceTreePath = renameSourceTreePath(event);

    const naming = pendingCreateRef.current;
    if (naming?.renamePath === sourceTreePath) {
      await commitPendingCreate(
        naming,
        event.isFolder
          ? folderPathToTreeDirectoryPath(event.destinationPath)
          : event.destinationPath,
      );
      return;
    }

    setError(null);

    const move = renameTreeMove(event);
    const claim = busyPlaces.claim([move.from, move.to], {
      alsoShown: projectedDestination === undefined ? [] : [projectedDestination],
    });
    const { failure, brainLeft } = await releaseWhenSettled(
      claim,
      renameTreePaths([move], { claim, shownAt: projectedDestination }),
    );
    if (brainLeft) return;

    if (failure !== null) {
      reportNamingFailure(failure);
      return;
    }

    recordFileOp({ kind: 'rename', label: treePathDisplayName(sourceTreePath), moves: [move] });
  }

  function handleTreeRename(event: FileTreeRenameEvent, projectedDestination?: string) {
    return finishBeforeUndo(renameFromTree(event, projectedDestination));
  }

  const handleTreeRenameEvent = useEffectEvent(handleTreeRename);

  const moveDialogRenameRow = useEffectEvent((event: FileTreeRenameEvent) => {
    const { from, to } = renameTreeMove(event);
    if (busyPlaces.overlaps([from, to])) return;
    if (from !== to && model.getItem(from) !== null && model.getItem(to) === null)
      model.move(from, to);
  });

  async function moveDroppedOperations(operations: readonly DropOperation[], claim: BusyClaim) {
    const focusedSource = operations.find((operation) => {
      const isFolder = operation.sourcePath.endsWith('/');
      const active = activePathRef.current;
      return (
        active &&
        (isFolder
          ? active.startsWith(`${treeDirectoryPathToFolderPath(operation.sourcePath)}/`)
          : operation.sourcePath === active)
      );
    });
    const renameFocusGeneration = beginLocalRenameFocus(
      focusedSource?.sourcePath ?? null,
      focusedSource?.sourcePath.endsWith('/') === true,
      claim,
    );
    setError(null);

    const moved: TreeMove[] = [];
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const pendingMoves = beginPendingTreeMoves(
      operations.map((operation) => ({
        from: operation.sourcePath,
        to: operation.destinationTreePath,
      })),
    );
    const progress = startMoveProgress(operations.length);
    let renamed: RenamedDocMapping[] = [];
    let renamedAssets: RenamedAssetMapping[] = [];
    const renamedFolders: RenamedFolderMapping[] = [];
    const activeBeforeRename = {
      documentPath: activePathRef.current,
      folderPath:
        activeTargetRef.current?.kind === 'folder' ? activeTargetRef.current.folderPath : null,
      assetPath:
        activeTargetRef.current?.kind === 'asset' ? activeTargetRef.current.assetPath : null,
    };
    let failureMessage: string | null = null;
    let failureUnconfirmed = false;
    let failureCause: 'refused' | 'unknown' = 'refused';
    let cutUnconfirmed = false;
    const earlier = earlierWritesTouching(
      operations
        .flatMap((operation) => [operation.sourcePath, operation.destinationTreePath])
        .map(treePathPlace),
      claim,
    );
    if (earlier !== null) await earlier;
    try {
      for (const operation of operations) {
        if (signal.aborted) break;
        const isFolder = operation.sourcePath.endsWith('/');
        const sourceIsAsset = !isFolder && isAssetTreePath(operation.sourcePath);
        const payload = isFolder
          ? {
              kind: 'folder' as const,
              fromPath: treeDirectoryPathToFolderPath(operation.sourcePath),
              toPath: treeDirectoryPathToFolderPath(operation.destinationTreePath),
            }
          : {
              kind: sourceIsAsset ? ('asset' as const) : ('file' as const),
              fromPath: operation.sourcePath,
              toPath: operation.destinationTreePath,
            };
        const identity = entryIdentity(
          findEntryByTreePath(operation.sourcePath, documentsRef.current),
        );

        const res = await sendKeyedFileChange('moveItem', {
          body: { ...payload, ...identity },
          scope: requestScope,
        });
        const parsed = await parseServerResponse(res, t`Failed to move`);
        if (signal.aborted) {
          if (parsed.ok)
            moved.push({ from: operation.sourcePath, to: operation.destinationTreePath });
          break;
        }

        if (!parsed.ok) {
          failureMessage = renameFailureMessage(parsed);
          failureUnconfirmed = writeOutcomeUnknown(res) || appliedBeforeFailing(parsed.body);
          if (res.status >= 500 && !refusedBeforeApplying(parsed.body)) failureCause = 'unknown';
          break;
        }
        const success = parseSuccessOrWarn(
          RenamePathReceiptSchema,
          parsed.body,
          'rename-path:drop',
          {
            renamed: [],
            renamedAssets: [],
            rewrittenDocs: [],
            skippedDocs: [],
            linksNotRewritten: null,
          },
        );
        recordRenameLinkRepair({
          fromPath: payload.fromPath,
          toPath: payload.toPath,
          result: success,
        });
        renamed = renamed.concat(success.renamed);
        renamedAssets = renamedAssets.concat(success.renamedAssets);
        if (isFolder) {
          renamedFolders.push({
            fromPath: treeDirectoryPathToFolderPath(operation.sourcePath),
            toPath: treeDirectoryPathToFolderPath(operation.destinationTreePath),
          });
        }
        moved.push({ from: operation.sourcePath, to: operation.destinationTreePath });
        progress?.advance(moved.length);
      }
    } catch (err) {
      if (signal.aborted) cutUnconfirmed = cutInFlight(err);
      else {
        console.warn('[FileTree] move failed:', err);
        failureCause = 'unknown';
        failureUnconfirmed = thrownWriteMayHaveApplied(err);
        failureMessage = failureUnconfirmed
          ? unconfirmedFileChangeGuidance()
          : progress
            ? t`Connection lost`
            : t`Network error — please try again`;
      }
    }

    const unconfirmedOperation = failureUnconfirmed ? operations[moved.length] : undefined;
    if (unconfirmedOperation !== undefined && !signal.aborted)
      keepUnconfirmedTreeMove(pendingMoves, {
        from: unconfirmedOperation.sourcePath,
        to: unconfirmedOperation.destinationTreePath,
      });
    settlePendingTreeMoves(
      pendingMoves,
      treeMovesToConfirmedPaths(moved, renamed, renamedAssets),
      signal.aborted,
    );
    if (signal.aborted) {
      clearPendingTreeMoves(pendingMoves);
      const brain = brainNameOf(requestScope.brain);
      if (brain === null) progress?.dismiss();
      else progress?.cutShort(moved.length, brain, cutUnconfirmed);
      return;
    }
    if (failureMessage !== null) {
      cancelRenameFocusIntent(renameFocusGeneration);
      resetModelToDocuments();
      if (progress)
        progress.fail(
          failureMessage,
          moved.length,
          failureUnconfirmed ? 'unconfirmed' : failureCause,
        );
      else toastFileChangeFailure(failureMessage, failureUnconfirmed);
    }
    if (moved.length > 0) {
      try {
        await applyRenamedDocuments(
          requestScope,
          renamed,
          renamedFolders,
          renamedAssets,
          activeBeforeRename,
          undefined,
          false,
          false,
          renameFocusGeneration,
        );
        if (failureMessage === null) progress?.succeed();
      } catch (reconcileErr) {
        cancelRenameFocusIntent(renameFocusGeneration);
        console.warn('[FileTree] post-move reconciliation failed', {
          err: reconcileErr,
          operationCount: operations.length,
          renamedCount: renamed.length,
          renamedAssetCount: renamedAssets.length,
        });
        if (failureMessage === null) progress?.dismiss();
        toast.show({
          title: t`Move succeeded but the sidebar may be out of date — refresh to resync`,
          tone: 'error',
        });
      }
      clearPendingTreeMoves(pendingMoves);
      if (signal.aborted) return;
      recordMoves(moved);
      return;
    }
    clearPendingTreeMoves(pendingMoves);
  }

  async function moveDroppedItems(event: FileTreeDropResult) {
    const operations = event.draggedPaths
      .map((sourcePath) => {
        const destinationTreePath = computeTreeDropDestinationPath(sourcePath, event.target);
        return sourcePath === destinationTreePath ? null : { sourcePath, destinationTreePath };
      })
      .filter((operation) => !!operation);
    if (operations.length === 0) return;
    if (refusePendingUpload(operations.map((operation) => operation.sourcePath))) {
      resetModelToDocuments();
      return;
    }
    const claim = busyPlaces.claim(
      operations.flatMap((operation) => [operation.sourcePath, operation.destinationTreePath]),
    );
    await releaseWhenSettled(claim, moveDroppedOperations(operations, claim));
  }

  function handleDropComplete(event: FileTreeDropResult) {
    return finishBeforeUndo(moveDroppedItems(event));
  }

  function recordMoves(moves: readonly TreeMove[]) {
    const [only] = moves;
    recordFileOp({
      kind: 'move',
      label: moves.length === 1 && only ? treePathDisplayName(only.from) : moves.length,
      moves,
    });
  }

  async function uploadClaimedFiles(
    drop: ExternalDrop,
    destinations: readonly string[],
    claim: BusyClaim,
    requestScope: BrainRequestScope,
  ) {
    const scopeSignal = requestScope.signal;
    setError(null);
    const earlier = earlierWritesTouching(destinations.map(treePathPlace), claim);
    if (earlier !== null) await earlier;

    if (scopeSignal.aborted) {
      showDropCancelled(requestScope);
      return;
    }
    const handedOver = await Promise.all(
      drop.uploads.map(async ({ file, parentDir, path }) => ({
        file,
        path,
        ...(await startCloudSidebarUpload(file, parentDir, scopeSignal)),
      })),
    );
    const settled = await Promise.all(
      handedOver.map(async ({ file, path, settled: outcome }) => ({
        file,
        path,
        outcome: await outcome,
      })),
    );
    let uploadedCount = 0;
    let addedCount = 0;
    let existingCount = 0;
    let stoppedCount = 0;
    const unreadable = drop.unreadableFiles.map((unreadablePath): FolderDropFailure => {
      const path = escapeNameForDisplay(unreadablePath);
      const filePath = renderFilePath(unreadablePath);
      return {
        path: unreadablePath,
        text: t`${path} couldn't be read on this device.`,
        notice: <Trans>{filePath} couldn't be read on this device.</Trans>,
      };
    });
    const failures = [...unreadable];
    const summarizedFailures = [...unreadable];
    for (const { file, path, outcome } of settled) {
      switch (outcome.kind) {
        case 'uploaded':
          uploadedCount += 1;
          break;
        case 'added':
          addedCount += 1;
          break;
        case 'exists':
          existingCount += 1;
          if (drop.summarized) break;
          toast.show({
            title: <Trans>Already in this folder</Trans>,
            tone: 'info',
            description: renderFilePath(outcome.path),
          });
          break;
        case 'failed': {
          const failure = {
            path,
            text: uploadFailureOfFile(outcome.copy, path),
            notice: renderOnLocaleChange(() => uploadFailureOfFile(outcome.copy, path)),
          };
          failures.push(failure);
          const storageRefusal = outcome.copy.outOfStorage !== undefined;
          if (storageRefusal && !scopeSignal.aborted)
            toastUploadFailure(() => outcome.copy, renderEntityName(file.name));
          else if (drop.summarized) summarizedFailures.push(failure);
          else if (!storageRefusal)
            toastUploadFailure(() => outcome.copy, renderEntityName(file.name));
          break;
        }
        case 'stopped':
          stoppedCount += 1;
          break;
      }
    }
    if (stoppedCount > 0 && scopeSignal.aborted) noteUploadsStoppedOnLeave();
    const shown = getShownBrain();
    const left =
      requestScope.brain !== null &&
      requestScope.brain.kind !== 'lone-file' &&
      (shown === null ||
        shown.kind === 'lone-file' ||
        brainKey(identityOf(shown.brain)) !== brainKey(identityOf(requestScope.brain.brain)));
    const uploadedTo = left ? brainNameOf(requestScope.brain) : null;
    reportExternalUploads(drop.parentDir, {
      ...(uploadedTo === null ? {} : { uploadedTo }),
      uploadedCount,
      addedCount,
      failedCount: failures.length,
      ...(failures.length === 1 && failures[0] !== undefined
        ? { soleFailure: failures[0].text }
        : {}),
    });
    if (drop.summarized)
      showFolderDropSummary(
        drop.parentDir,
        existingCount,
        summarizedFailures,
        drop.unreadableFolders,
      );
  }

  function showDropCancelled(requestScope: BrainRequestScope) {
    const brain = brainNameOf(requestScope.brain);
    if (brain === null) return;
    const brainName = <EntityName>{brain}</EntityName>;
    toast.show({ title: <Trans>No files were added to {brainName}.</Trans> });
  }

  function showFolderDropSummary(
    parentDir: string,
    existingCount: number,
    failures: readonly FolderDropFailure[],
    unreadableFolders: readonly string[],
  ) {
    const where = parentDir ? renderFilePath(parentDir) : <Trans>Brain root</Trans>;
    if (existingCount > 0) {
      toast.show({
        title: (
          <Plural
            value={existingCount}
            one="One file was already there"
            other={`${existingCount} files were already there`}
          />
        ),
        tone: 'info',
        description: where,
      });
    }
    const failedCount = failures.length;
    if (failedCount > 0) {
      toast.show({
        title: renderOnLocaleChange(() =>
          plural(failedCount, {
            one: '1 file failed to upload',
            other: `${failedCount} files failed to upload`,
          }),
        ),
        tone: 'error',
        description: renderListedNotices(
          failures.map(({ path, notice }) => ({ key: path, notice })),
        ),
      });
    }
    if (unreadableFolders.length > 0) {
      toast.show({
        title: renderOnLocaleChange(() =>
          plural(unreadableFolders.length, {
            one: "A folder couldn't be read on this device",
            other: "# folders couldn't be read on this device",
          }),
        ),
        tone: 'error',
        description: renderListedNotices(
          unreadableFolders.map((folder) => {
            const folderPath = renderFilePath(folder);
            return { key: folder, notice: <Trans>Nothing in {folderPath} was added.</Trans> };
          }),
        ),
      });
    }
  }

  function showDropRefusal(refusal: DropRefusal) {
    if (refusal.kind === 'file-too-large') {
      toastUploadFailure(() => ({
        ...uploadRefusalCopy({
          cause: 'too-large',
          fileName: refusal.path,
          limitBytes: refusal.maxFileBytes,
          nextStep: 'use-smaller-file',
        }),
        description: t`Nothing was added. Remove this file or make it smaller, then drop again.`,
      }));
      return;
    }
    const maxFiles = MAX_FILES_PER_DROP;
    const onDesktop = brainCapabilities().desktopWindow;
    if (refusal.kind === 'too-many-files') {
      toast.show({
        title: renderOnLocaleChange(() => t`Too many files to add at once`),
        tone: 'error',
        description: renderOnLocaleChange(() => {
          const maxTotal = formatLocalizedFileSize(MAX_BYTES_PER_DROP);
          return onDesktop
            ? t`Nothing was added. This drop has more than ${maxFiles} files, and drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync.`
            : t`Nothing was added. This drop has more than ${maxFiles} files, and drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync in the desktop app.`;
        }),
      });
      return;
    }
    toast.show({
      title: renderOnLocaleChange(() => t`Too much to add at once`),
      tone: 'error',
      description: renderOnLocaleChange(() => {
        const maxTotal = formatLocalizedFileSize(MAX_BYTES_PER_DROP);
        return onDesktop
          ? t`Nothing was added. Drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync.`
          : t`Nothing was added. Drops are limited to ${maxFiles} files and ${maxTotal}. To add a bigger folder, use Folder sync in the desktop app.`;
      }),
    });
  }

  async function uploadExternalDrop(roots: readonly DroppedRoot[], parentDir: string) {
    const requestScope = takeBrainRequestScope();
    const targetFolder = folderPathToTreeDirectoryPath(parentDir);
    if (
      busyPlaces
        .snapshot()
        .claimed.some((busy) => busy.endsWith('/') && targetFolder.startsWith(busy))
    ) {
      toast.show({
        title: <Trans>That folder is busy</Trans>,
        tone: 'error',
        description: (
          <Trans>
            Nothing was added. Drop again once the current change to this folder finishes.
          </Trans>
        ),
      });
      return;
    }
    const rootPlaces = roots.map((root) =>
      root.kind === 'folder'
        ? folderPathToTreeDirectoryPath(folderUnder(parentDir, [root.entry.name]))
        : `${folderPathToTreeDirectoryPath(parentDir)}${root.file.name}`,
    );
    const claim = busyPlaces.claim(rootPlaces, { shown: false });
    await releaseWhenSettled(claim, uploadClaimedDrop(roots, parentDir, claim, requestScope));
  }

  async function uploadClaimedDrop(
    roots: readonly DroppedRoot[],
    parentDir: string,
    claim: BusyClaim,
    requestScope: BrainRequestScope,
  ) {
    const capped = isCloudBrain();
    const collected = await collectDroppedFiles(roots, {
      maxFiles: capped ? MAX_FILES_PER_DROP : Number.POSITIVE_INFINITY,
    });
    if (requestScope.signal.aborted) {
      showDropCancelled(requestScope);
      return;
    }
    if (collected.kind === 'too-many-files') {
      showDropRefusal(collected);
      return;
    }
    const { files, unreadableFiles, unreadableFolders } = collected;
    const refusal = capped ? refuseDrop(files, advertisedOrCompiledUploadLimits().maxSize) : null;
    if (refusal !== null) {
      showDropRefusal(refusal);
      return;
    }
    const drop: ExternalDrop = {
      parentDir,
      uploads: files.map(({ file, folders }) => ({
        file,
        parentDir: folderUnder(parentDir, folders),
        path: [...folders, file.name].join('/'),
      })),
      unreadableFiles,
      unreadableFolders,
      summarized: roots.some((root) => root.kind === 'folder'),
    };
    const destinations = drop.uploads.map(
      ({ file, parentDir: uploadDir }) => `${folderPathToTreeDirectoryPath(uploadDir)}${file.name}`,
    );
    if (destinations.length + unreadableFiles.length + unreadableFolders.length === 0) {
      toast.show({
        title: renderOnLocaleChange(() => t`No files to add`),
        tone: 'info',
        description: renderOnLocaleChange(
          () => t`Files and folders whose names start with “.” are skipped.`,
        ),
      });
      return;
    }
    await uploadClaimedFiles(drop, destinations, claim, requestScope);
  }

  function reportExternalUploads(
    parentDir: string,
    report: {
      readonly uploadedCount: number;
      readonly addedCount: number;
      readonly failedCount: number;
      readonly soleFailure?: string;
      readonly uploadedTo?: string;
    },
  ) {
    const { uploadedCount, addedCount, failedCount, soleFailure, uploadedTo } = report;
    try {
      if (uploadedCount + addedCount > 0) {
        emitDocumentsChanged(
          ['files', 'backlinks', 'graph'],
          SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL,
        );
      }
      if (uploadedCount > 0) {
        toast.show({
          title:
            uploadedTo === undefined ? (
              <Plural
                value={uploadedCount}
                one="Uploaded one file"
                other={`Uploaded ${uploadedCount} files`}
              />
            ) : (
              renderLocalizedMessage(
                msg({
                  message:
                    '{uploadedCount, plural, one {Uploaded one file to {uploadedTo}} other {Uploaded {uploadedCount} files to {uploadedTo}}}',
                }),
                { uploadedCount: uploadedCount, uploadedTo: renderEntityName(uploadedTo) },
              )
            ),
          tone: 'success',
          description: parentDir ? renderFilePath(parentDir) : <Trans>Brain root</Trans>,
        });
      }
      if (addedCount > 0) {
        toast.show({
          title:
            uploadedTo === undefined ? (
              <Plural value={addedCount} one="Added one file" other={`Added ${addedCount} files`} />
            ) : (
              renderLocalizedMessage(
                msg({
                  message:
                    '{addedCount, plural, one {Added one file to {uploadedTo}} other {Added {addedCount} files to {uploadedTo}}}',
                }),
                { addedCount: addedCount, uploadedTo: renderEntityName(uploadedTo) },
              )
            ),
          tone: 'success',
          description: parentDir ? renderFilePath(parentDir) : <Trans>Brain root</Trans>,
        });
      }

      if (failedCount > 0) {
        setError(
          soleFailure !== undefined
            ? soleFailure
            : uploadedCount + addedCount > 0
              ? plural(failedCount, {
                  one: '1 file failed to upload',
                  other: `${failedCount} files failed to upload`,
                })
              : t`Failed to upload file`,
        );
      }
    } catch (err) {
      const message = t`Upload may have succeeded but the sidebar is out of date — refresh to resync`;
      console.warn('[FileTree] upload post-upload reconciliation failed:', err);
      toast.show({ title: message, tone: 'error' });
      setError(message);
    }
  }

  function showCreatedDocument(path: string) {
    const docExt = pageExtensionOf(path);
    const newFileEntry: FileEntry = {
      kind: 'document',
      documentPath: path,
      docExt,
      modified: new Date().toISOString(),
      size: 0,
    };
    addPage(path, docExt);
    setDocuments((current) => {
      if (current.some((entry) => isDocumentEntry(entry) && entry.documentPath === path)) {
        return current;
      }
      const next = [...current, newFileEntry];
      markNextDocumentsAsApplied(next);
      recordOptimisticAdd(newFileEntry);
      return next;
    });
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
    navigateWithPulse({ kind: 'doc', documentPath: path });
  }

  function beginCreating(kind: 'file' | 'folder', parentDir: string) {
    if (kind === 'file' && !fileOps.createPage) return;
    if (kind === 'folder' && !fileOps.createFolder) return;

    const naming = pendingCreateRef.current;
    if (naming && !renameInputFor(naming.renamePath)) cancelPendingCreate(naming);
    if (pendingCreateRef.current || committingCreateRef.current) return;

    let placeholder: { addPath: string; renamePath: string };
    try {
      placeholder = createTreePlaceholder(kind, parentDir, [
        ...treePaths,
        ...folderTreePathsRef.current,
      ]);
    } catch (err) {
      console.warn('[FileTree] create placeholder failed:', err);
      toast.show({ title: t`Could not start creating a new item`, tone: 'error' });
      return;
    }
    if (busyPlaces.overlaps([placeholder.renamePath])) return;
    setError(null);
    nameCreatedItem(
      {
        kind,
        renamePath: placeholder.renamePath,
        row: holdPendingTreeCreate(kind, placeholder.addPath),
        disposeListeners: () => {},
        watchField: () => {},
        host: fileTreeHostRef.current,
      },
      'create',
    );
  }

  function startCreating(kind: 'file' | 'folder', parentDir: string) {
    const parentTreePath = folderPathToTreeDirectoryPath(parentDir);
    const parent = parentDir === '' ? null : asDirectoryHandle(model.getItem(parentTreePath));
    if (parent && (!parent.isExpanded() || loadingDirectories.has(parentTreePath))) {
      parent.expand();
      setCreateAfterListing({ kind, parentDir });
      return;
    }
    beginCreating(kind, parentDir);
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: beginCreating reads the latest render; the awaited create and the folders still loading are the triggers.
  useEffect(() => {
    if (createAfterListing === null) return;
    if (loadingDirectories.has(folderPathToTreeDirectoryPath(createAfterListing.parentDir))) return;
    setCreateAfterListing(null);
    beginCreating(createAfterListing.kind, createAfterListing.parentDir);
  }, [createAfterListing, loadingDirectories]);

  function expandSubtree(treePath: string) {
    const root = folderPathToTreeDirectoryPath(treePath);
    startTransition(() => {
      for (const folderPath of folderTreePathsRef.current) {
        if (folderPath === root || folderPath.startsWith(root)) {
          const item = asDirectoryHandle(model.getItem(folderPath));
          if (item) {
            item.expand();
          }
        }
      }
    });
  }

  function collapseSubtree(treePath: string) {
    const root = folderPathToTreeDirectoryPath(treePath);
    const activeAncestors = new Set(activeAncestorTreePathsRef.current);
    startTransition(() => {
      for (const folderPath of [...folderTreePathsRef.current].reverse()) {
        if (
          (folderPath === root || folderPath.startsWith(root)) &&
          !activeAncestors.has(folderPath)
        ) {
          const item = asDirectoryHandle(model.getItem(folderPath));
          if (item) {
            item.collapse();
          }
        }
      }
    });
  }

  function selectedRenderedTreeRow(): HTMLElement | undefined {
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    return (
      shadow?.querySelector<HTMLElement>('[aria-selected="true"][data-item-path]') ?? undefined
    );
  }

  function sameSelectionTarget(renderedTreePath: string | null, selectedTreePath: string) {
    if (renderedTreePath === null) return null;
    const rendered = normalizeSelectionPath(renderedTreePath);
    return stripTrailingSlash(rendered) === stripTrailingSlash(selectedTreePath) ? rendered : null;
  }

  useLayoutEffect(() => {
    documentsRef.current = documents;
    documentsBeforeRemovalsRef.current = documentsBeforeRemovals;
    stillUploadingPathsRef.current = stillUploadingPaths;
    requestDeleteRef.current = requestDelete;
    withPendingRowsRef.current = (entries) =>
      withPendingTreeCreates(
        withoutPendingTreeRemovals(
          withPendingUploadRows(
            entries,
            assetUploadStatuses,
            waitingUploadPaths,
            pendingUploadVisibility,
            { settled: settledUploadRows, dropped: droppedUploadRows },
          ).documents,
          pendingTreeRemovals,
        ),
        pendingTreeCreates,
      ).documents;
    pendingCreatePathsRef.current = pendingCreatePaths;
    rowDecorationIndexRef.current = rowDecorationIndex;
    openTabsRef.current = openTabs;
    pageMetaRef.current = pageMeta;
    documentIndexRef.current = documentIndex;
    activePathRef.current = activePath;
    activeTargetRef.current = activeTarget;
    assetTreePathsRef.current = assetTreePaths;
    localOnlyPathsRef.current = localOnlyPaths;
    sidebarSortRef.current = sidebarSort;
    entryByTreePathRef.current = entriesByTreePath;
    nestedParentsRef.current = nestedParents;
    pinnedNestPagesRef.current = pinnedNestPages;
    shownNestPagesRef.current = shownNestPages;
    hiddenNestedFilesRef.current = hiddenNestedFiles;
    nestedRowsRef.current = nestedRows;
    treePathsRef.current = treePaths;
    modelTreePathsRef.current = modelTreePaths;
    folderTreePathsRef.current = folderTreePaths;
    activeAncestorTreePathsRef.current = activeAncestorTreePaths;
    observeExpandedFolderPathsRef.current = observeExpandedFolderPaths;
    isLocalOnlyFolderRef.current = (folderPath) =>
      localOnlyPaths.has(folderPathToTreeDirectoryPath(folderPath));
    uploadExternalDropRef.current = (roots, parentDir) => {
      void uploadExternalDrop(roots, parentDir);
    };
    handleSelectionChangeRef.current = (selectedPaths) => {
      const mirrored = mirroredSelectionPathRef.current;
      const mirroredPathMoved =
        mirrored !== null && model.getItem(mirrored) === null && selectedPaths.length === 1;
      mirroredSelectionPathRef.current = mirroredPathMoved ? (selectedPaths[0] ?? null) : null;
      if (dropHiddenMirroredSelection(model, selectedPaths, mirrored, suppressSelectionRef)) return;
      if (suppressSelectionRef.current || sidebarDragInProgressRef.current) return;
      if (selectedPaths.length !== 1) return;
      const selected = selectedPaths[0];
      if (selected) {
        const selectedTreePath = normalizeSelectionPath(selected);
        const pendingExactFileSelection = pendingExactFileSelectionRef.current;
        const hasPendingExactFileSelection =
          pendingExactFileSelection !== null && pendingExactFileSelection.path === selectedTreePath;
        const targetTreePath = hasPendingExactFileSelection
          ? pendingExactFileSelection.path
          : selectedTreePath;
        pendingExactFileSelectionRef.current = null;
        const pinnedClick = pinnedFolderClickRef.current;
        if (pinnedClick?.path === selectedTreePath && pinnedClick.event.eventPhase !== Event.NONE) {
          restoreMirroredSelection(
            model,
            activeTreePath,
            suppressSelectionRef,
            mirroredSelectionPathRef,
          );
          return;
        }
        setCreationDirCleared(false);
        queueMicrotask(() => {
          const row = hasPendingExactFileSelection
            ? pendingExactFileSelection.row
            : selectedRenderedTreeRow();
          const renderedTreePath = sameSelectionTarget(
            row?.dataset.itemPath ?? null,
            targetTreePath,
          );
          activateTreePath(
            normalizeSelectionPath(renderedTreePath ?? targetTreePath),
            documentsRef.current,
            renderedTreePath !== null ? row : undefined,
          );
        });
      }
    };
    handleRenameErrorRef.current = (message) => {
      if (recoverMarkdownRenameConflict(message)) return;
      const naming = pendingCreateRef.current;
      if (naming !== null && model.getFocusedPath() === naming.renamePath) {
        toast.show({ title: message, tone: 'error' });
        naming.disposeListeners();
        nameCreatedItem(naming, 'withdraw');
        return;
      }
      toast.show({ title: message, tone: 'error' });
    };
    handleRenameRef.current = (event) => {
      const source = renameSourceTreePath(event);
      const raw = renameInputFor(source)?.value ?? treeLeafName(event.destinationPath);
      const result = treeInputDestination(source, raw, pendingCreateRef.current?.renamePath);
      if (!result.ok) {
        toast.show({ title: pathInputError(result), tone: 'error' });
        const pending = pendingCreateRef.current;
        queueMicrotask(() => {
          if (pending?.renamePath === source) dropPendingCreate(pending);
          resetModelToDocuments();
        });
        return;
      }
      return handleTreeRename(
        { ...event, destinationPath: result.path },
        event.isFolder ? undefined : event.destinationPath,
      );
    };
    pendingCreateRef.current?.watchField();
    endNamingRef.current = (removedPath) => {
      const naming = pendingCreateRef.current;
      if (naming === null) return;
      if (removedPath === undefined ? !treeGone(naming) : removedPath !== naming.renamePath) return;
      dropPendingCreate(naming);
    };
    handleDropCompleteRef.current = handleDropComplete;
  });

  useEffect(() => {
    const handleKeyDown = (event: Event) => {
      if (!(event instanceof KeyboardEvent)) return;
      const isPlatformShortcut = (event.metaKey || event.ctrlKey) && !event.altKey;
      const key = event.key.toLowerCase();
      const isSelectAll = isPlatformShortcut && key === 'a';
      const isDuplicate = isPlatformShortcut && !event.shiftKey && key === 'd';
      const isCopy = isPlatformShortcut && !event.shiftKey && key === 'c';
      const isPaste = isPlatformShortcut && !event.shiftKey && key === 'v';
      const isDelete =
        !event.altKey &&
        !event.shiftKey &&
        ((event.metaKey && !event.ctrlKey && key === 'backspace') ||
          (!event.metaKey && !event.ctrlKey && key === 'delete'));
      if (!isSelectAll && !isDuplicate && !isCopy && !isPaste && !isDelete) return;
      if (isEditableKeyboardTarget(event.composedPath()[0] ?? event.target)) return;

      const host = fileTreeHostRef.current;
      const target = event.target;
      const activeElement = document.activeElement;
      const eventStartedInTree = target instanceof Node && host?.contains(target);
      const focusIsInTree = activeElement instanceof Node && host?.contains(activeElement);
      if (!eventStartedInTree && !focusIsInTree) return;
      if ((isDuplicate || isPaste || isDelete) && !canEditRef.current) return;

      if (isCopy) {
        const copiedTarget = resolveDuplicableKeyboardTarget(
          model,
          documentsRef.current,
          assetTreePathsRef.current,
        );
        if (!copiedTarget) return;
        copiedKeyboardTargetRef.current = copiedTarget;
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (isPaste) {
        const copiedTarget = copiedKeyboardTargetRef.current;
        if (!copiedTarget) return;
        void handleDuplicateTargetRef.current(copiedTarget);
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (isDuplicate) {
        const duplicateTarget = resolveDuplicableKeyboardTarget(
          model,
          documentsRef.current,
          assetTreePathsRef.current,
        );
        if (!duplicateTarget) return;
        void handleDuplicateTargetRef.current(duplicateTarget);
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      if (isDelete) {
        const targets = resolveKeyboardDeleteTargets(
          model,
          documentsRef.current,
          mirroredSelectionPathRef.current,
        );
        if (targets.length === 0) return;
        if (rowActionsHeld(busyPlaces, targets.map(targetTreePath))) return;
        requestDeleteRef.current(targets);
        event.preventDefault();
        event.stopPropagation();
        return;
      }

      mirroredSelectionPathRef.current = null;
      const selectedPaths = new Set([...folderTreePathsRef.current, ...treePathsRef.current]);
      suppressSelectionRef.current = true;
      for (const treePath of selectedPaths) {
        if (!treePath) continue;
        model.getItem(treePath)?.select();
      }
      queueMicrotask(() => {
        suppressSelectionRef.current = false;
      });
      event.preventDefault();
      event.stopPropagation();
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => document.removeEventListener('keydown', handleKeyDown, true);
  }, [model, busyPlaces]);

  useEffect(() => {
    const handleFileOpShortcut = (event: KeyboardEvent) => {
      const direction = fileOpShortcutDirection(event, fileTreeHostRef.current);
      if (direction === null) return;
      event.preventDefault();
      event.stopPropagation();
      void undoOrRedoFileOp(direction);
    };
    document.addEventListener('keydown', handleFileOpShortcut, true);
    return () => document.removeEventListener('keydown', handleFileOpShortcut, true);
  }, []);

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const toTitle = (treePath: string) =>
      treePath.endsWith('/') ? treePath.slice(0, -1) : treePath;
    const localOnly = new Set(localOnlySignature === '' ? [] : localOnlySignature.split('\0'));
    const localOnlyTitle = t`Only on this computer`;
    const stampTitles = () =>
      stampRowTitles(
        shadow,
        (treePath) => (localOnly.has(treePath) ? localOnlyTitle : toTitle(treePath)),
        toTitle,
      );
    stampTitles();
    const observer = new MutationObserver(stampTitles);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path', 'data-item-context-hover'],
    });
    return () => observer.disconnect();
  }, [loading, documents.length, localOnlySignature, t]);

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const fileMarker = { paths: new Set(namesakeFileSignature.split('\0')), label: fileLabel };
    const apply = () => applyExtensionBadges(shadow, fileMarker);
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, documents.length, namesakeFileSignature, fileLabel]);

  useEffect(() => {
    if (loading) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const localOnly = new Set(localOnlySignature === '' ? [] : localOnlySignature.split('\0'));
    const description = t`Only on this computer`;
    const apply = () => applyLocalOnlyDescriptions(shadow, localOnly, description);
    apply();
    if (localOnly.size === 0) return;
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, localOnlySignature, t]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: i18n.locale is an intentional re-run trigger, not a value the body reads; the strings it controls are written inside applyUploadStateIndicators.
  useEffect(() => {
    if (loading) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const apply = () => applyUploadStateIndicators(shadow, rowStatuses, uploadLimits);
    apply();
    const observer = new MutationObserver(apply);
    observer.observe(shadow, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-item-path'],
    });
    return () => observer.disconnect();
  }, [loading, rowStatuses, uploadLimits, i18n.locale]);

  useEffect(trackInputModality, []);
  const updateRenameHint = useEffectEvent(
    (input: HTMLInputElement, submit: boolean, showHidden: boolean) => {
      const source = input.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath;
      if (!source) return true;
      const result = treeInputDestination(
        source,
        input.value,
        pendingCreateRef.current?.renamePath,
      );
      const hidden = result.ok && isHiddenByHiddenFilesToggle({ path: result.path }, showHidden);
      const description = result.ok
        ? pathInputHint(result.path, treeLeafName(result.path) !== input.value, hidden)
        : pathInputError(result);
      input.ariaInvalid = String(!result.ok);
      input.ariaDescription = description;
      if (description === null) {
        setRenameHint(null);
      } else {
        const tone = !result.ok ? 'error' : hidden ? 'warning' : 'info';
        let message = description;
        if (hidden) message = t`Will be hidden from this list.`;
        if (
          !result.ok &&
          result.reason === 'trailing-dot-or-space' &&
          result.segment === input.value.trim()
        )
          message = t`Can’t end with a dot or space.`;
        setRenameHint({
          input,
          tone,
          description,
          message,
          reveal: result.ok ? lastInputWasKeyboard() : submit,
        });
      }
      return result.ok;
    },
  );

  useEffect(() => {
    if (loading || documents.length === 0) return;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return;
    const stopObserving = observeRenameInputAffordance(shadow, () => setRenameHint(null));
    const focused = shadow.activeElement;
    if (focused instanceof HTMLInputElement && focused.hasAttribute('data-item-rename-input'))
      updateRenameHint(focused, false, showHiddenFiles);
    const onRenameInput = (event: Event) => {
      const input = event.target;
      if (!(input instanceof HTMLInputElement) || !input.hasAttribute('data-item-rename-input'))
        return;
      if (event.type === 'blur') {
        setRenameHint(null);
        return;
      }
      const submit = event instanceof KeyboardEvent;
      if (submit && (event.key !== 'Enter' || isNativeImeCompositionKey(event))) return;
      if (!updateRenameHint(input, submit, showHiddenFiles) && submit) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const controller = new AbortController();
    for (const name of ['focus', 'input', 'blur', 'keydown'])
      shadow.addEventListener(name, onRenameInput, { signal: controller.signal, capture: true });
    return () => {
      controller.abort();
      stopObserving();
    };
  }, [loading, documents.length, showHiddenFiles]);

  const folderStateCacheRef = useRef<{ folderCount: number; expandedCount: number }>({
    folderCount: 0,
    expandedCount: 0,
  });

  const startCreatingRef = useRef(startCreating);
  useEffect(() => {
    startCreatingRef.current = startCreating;
  });

  useImperativeHandle(
    ref,
    () => ({
      startCreating(kind, parentDir) {
        void startCreatingRef.current(kind, parentDir);
      },
      expandAll() {
        collapsedActiveAncestorsRef.current.clear();
        startTransition(() => {
          for (const folderPath of folderTreePathsRef.current) {
            const item = asDirectoryHandle(model.getItem(folderPath));
            if (item) {
              item.expand();
            }
          }
        });
      },
      collapseAll() {
        const activeAncestors = new Set(activeAncestorTreePathsRef.current);
        setExpandedNestPages(new Set());
        startTransition(() => {
          for (const folderPath of [...folderTreePathsRef.current].reverse()) {
            if (activeAncestors.has(folderPath)) continue;
            const item = asDirectoryHandle(model.getItem(folderPath));
            if (item) {
              item.collapse();
            }
          }
        });
      },
      openSearch() {
        model.openSearch();
      },
      getFolderState() {
        const paths = folderTreePathsRef.current;
        let expandedCount = 0;
        for (const p of paths) {
          if (asDirectoryHandle(model.getItem(p))?.isExpanded()) expandedCount++;
        }
        const folderCount = paths.length;
        const cached = folderStateCacheRef.current;
        if (cached.folderCount === folderCount && cached.expandedCount === expandedCount) {
          return cached;
        }
        const next = { folderCount, expandedCount };
        folderStateCacheRef.current = next;
        return next;
      },
      isCreationTargetCleared() {
        return creationDirClearedRef.current;
      },
      subscribe(listener: () => void) {
        handleListenersRef.current.add(listener);
        const unsubscribeModel = model.subscribe(listener);
        return () => {
          handleListenersRef.current.delete(listener);
          unsubscribeModel();
        };
      },
    }),
    [model],
  );

  async function applyDeleteAftermath(
    scope: BrainRequestScope,
    itemKeys: ReadonlyMap<string, string>,
    successfulTargets: readonly FileTreeTarget[],
    deletedPaths: readonly string[],
    deletedFolderPaths: readonly string[],
    discardedDraftPaths: readonly string[] = [],
  ) {
    const tabsToClose = collectTabsToCloseForDelete(
      successfulTargets,
      documentsBeforeRemovalsRef.current,
      collectTreeFolderPathsFromDocuments(documentsBeforeRemovalsRef.current),
    );
    const naming = pendingCreateRef.current;
    if (
      naming &&
      successfulTargets.some((target) =>
        deleteTargetCoversPendingCreate(target, {
          kind: naming.kind,
          createdPath: stripTrailingSlash(naming.renamePath),
        }),
      )
    ) {
      dropPendingCreate(naming);
    }
    const deleted = new Set([
      ...successfulTargets.filter((target) => target.kind === 'file').map((target) => target.path),
      ...deletedPaths,
    ]);
    const deletedFolders = new Set([...tabsToClose.folderPaths, ...deletedFolderPaths]);
    const deletedAssets = new Set([
      ...tabsToClose.assetPaths,
      ...successfulTargets.filter((target) => target.kind === 'asset').map((target) => target.path),
    ]);
    if (deletedFolderPaths.length > 0) {
      const inside = (path: string) =>
        deletedFolderPaths.some((folder) => path.startsWith(`${folder}/`));
      const locations = await folderDocumentLocations(scope, deletedFolderPaths);
      if (scope.signal.aborted) return;
      for (const [documentPath, location] of locations)
        if (location === null) deleted.add(documentPath);
      for (const tabId of openTabs) {
        const tab = parseEditorTabId(tabId);
        if (tab.kind === 'asset' && inside(tab.assetPath)) deletedAssets.add(tab.assetPath);
        if (tab.kind === 'folder' && inside(tab.folderPath)) deletedFolders.add(tab.folderPath);
      }
    }
    const deletedHere = [...deleted].filter(
      (documentPath) => !discardedDraftPaths.includes(documentPath),
    );
    await reconcileLocalRemoval({
      tabMountKeys,
      itemKeys,
      tabIdsToClose: [
        ...deletedHere.map((documentPath) => docTabId(documentPath)),
        ...[...deletedFolders].map((folderPath) => folderTabId(folderPath)),
        ...[...deletedAssets].map((assetPath) => assetTabId(assetPath)),
      ],
      documentPathsToClear: deletedHere,
    });

    for (const target of successfulTargets) {
      const treePath = targetTreePath(target);
      if (model.getItem(treePath)) {
        model.remove(treePath, target.kind === 'folder' ? { recursive: true } : undefined);
      }
    }
    setDocuments((current) => {
      let next = applyDeleteToDocuments(current, [...deleted], undefined, [...deletedAssets]);
      for (const folderPath of deletedFolders) {
        next = applyDeleteToDocuments(next, [], folderPath);
      }
      markNextDocumentsAsApplied(next);
      return next;
    });
    emitDocumentsChanged(['files', 'backlinks', 'graph'], SIDEBAR_REFRESH_FOLLOWS_SERVER_SIGNAL);
  }

  function deleteTargetsOnServer(
    targets: readonly FileTreeDeleteTarget[],
    { permanent }: DeleteOptions,
    { inBackground = false }: { readonly inBackground?: boolean } = {},
  ): Promise<ServerDeletion> {
    const deletedPaths: string[] = [];
    const discardedDraftPaths: string[] = [];
    const deletedFolderPaths: string[] = [];
    const successfulTargets: FileTreeTarget[] = [];
    const trashed: TrashedItem[] = [];
    function recordDeleted(target: FileTreeTarget, deletion: DeletePathSuccess) {
      deletedPaths.push(...deletion.deletedPaths);
      const entry = trashedItem(
        { kind: target.kind, path: target.path },
        trashTargetDisplayName(target),
        deletion,
      );
      if (entry !== null) trashed.push(entry);
      if (target.kind === 'folder') {
        deletedFolderPaths.push(target.path);
      }
      successfulTargets.push(target);
    }
    const requestScope = takeBrainRequestScope();
    const { signal } = requestScope;
    const pendingBrain = presentedPendingBrain();
    const itemKeys = new Map<string, string>();
    for (const entry of documentsBeforeRemovalsRef.current) {
      const { id } = entryIdentity(entry);
      if (id === undefined) continue;
      const address = isDocumentEntry(entry)
        ? docTabId(entry.documentPath)
        : isFolderEntry(entry)
          ? folderTabId(entry.path)
          : assetTabId(entry.path);
      itemKeys.set(address, tabItemKey(address, id));
    }
    async function deleteTarget(target: FileTreeDeleteTarget): Promise<DeleteFailure | null> {
      const kind = target.kind;
      if (pendingBrain !== null) {
        const draft = await deletePendingDraftPath(pendingBrain, target, discardDraftOnThisDevice);
        if (draft.kind === 'refused')
          return { kind: 'refused', target, message: draft.message, unconfirmed: false };
        if (draft.kind === 'deleted') {
          if (draft.warning !== undefined) toast.show({ title: draft.warning, tone: 'warning' });
          discardedDraftPaths.push(...draft.deletedPaths);
          recordDeleted(target, {
            deletedPaths: [...draft.deletedPaths],
            trashEntryId: null,
          });
          return null;
        }
      }
      const res = await sendFileDelete('deleteItem', {
        body: {
          kind,
          path: target.path,
          ...(target.identity ?? targetIdentity(target, documentsBeforeRemovalsRef.current)),
          ...(permanent ? { permanent } : {}),
        },
        scope: requestScope,
      });
      const parsed = await parseServerResponse(res, t`Failed to delete path`);
      if (!parsed.ok) {
        const standing = standingDeleteOf(parsed.body);
        if (standing !== undefined) recordDeleted(target, standing);
        return {
          kind: 'refused',
          target,
          message:
            assetUploadingRefusalMessage(parsed.body) ??
            deleteRefusalSentence(parsed.body) ??
            parsed.title,
          unconfirmed: writeOutcomeUnknown(res),
        };
      }
      const fallback: DeletePathSuccess = { deletedPaths: [], trashEntryId: null };
      recordDeleted(
        target,
        parseSuccessOrWarn(ReceivedDeleteSchema, parsed.body, 'delete-path', fallback),
      );
      return null;
    }
    async function deleteSequentially(): Promise<DeleteFailure | null> {
      for (const target of targets) {
        const failure = await deleteTarget(target).catch((error: unknown): DeleteFailure => {
          const unconfirmed = thrownWriteMayHaveApplied(error);
          console.warn(
            unconfirmed ? '[FileTree] delete got no answer:' : '[FileTree] delete failed:',
            error,
          );
          return { kind: 'thrown', target, error, unconfirmed };
        });
        if (failure !== null) return failure;
      }
      return null;
    }
    async function applyCompletedDeletions(deletionFailed: boolean) {
      if (successfulTargets.length === 0) return;
      try {
        await applyDeleteAftermath(
          requestScope,
          itemKeys,
          successfulTargets,
          deletedPaths,
          deletedFolderPaths,
          discardedDraftPaths,
        );
      } catch (aftermathError) {
        if (!deletionFailed && !inBackground) throw aftermathError;
        console.warn('[FileTree] delete aftermath failed:', aftermathError);
      }
    }
    const brain = brainNameOf(requestScope.brain);
    const left = (unconfirmed: boolean): ServerDeletion => ({
      brainLeft: true,
      unconfirmed,
      deleted: successfulTargets,
      brain,
      trashed,
      failure: null,
    });
    return deleteSequentially().then(async (failure): Promise<ServerDeletion> => {
      if (signal.aborted) return left(failure?.kind === 'thrown' && cutInFlight(failure.error));
      await applyCompletedDeletions(failure !== null);
      return {
        brainLeft: signal.aborted,
        unconfirmed: false,
        deleted: successfulTargets,
        brain,
        trashed,
        failure,
      };
    });
  }

  function offerDeleteUndo(trashed: readonly TrashedItem[]): void {
    const step = deleteStep(trashed);
    if (step === null) return;
    recordFileOp(step);
    const label = trashed.length === 1 ? <EntityName>{step.label}</EntityName> : step.label;
    offerFileOpUndo(<Trans>Moved {label} to the Trash</Trans>, step);
  }

  async function deleteTargetsAndRecord(
    targets: readonly FileTreeDeleteTarget[],
    options: DeleteOptions,
  ): Promise<void> {
    const { brainLeft, unconfirmed, deleted, brain, trashed, failure } =
      await deleteTargetsOnServer(targets, options);
    if (brainLeft) {
      if (brain !== null)
        toastCutShort(
          options.permanent ? 'deleted' : 'trashed',
          deleted.length,
          targets.length,
          brain,
          unconfirmed,
        );
      return;
    }
    offerDeleteUndo(trashed);
    if (failure?.kind === 'refused') toastFileChangeFailure(failure.message, failure.unconfirmed);
    if (failure?.kind !== 'thrown') return;
    if (failure.unconfirmed) {
      toastFileChangeFailure(unconfirmedFileChangeGuidance(), true);
      return;
    }
    toast.show({
      title: deleteFailedTitle(deletesTo),
      tone: 'error',
      description: resolveErrorMessage(failure.error, String(failure.error)),
    });
  }

  function hardDeleteTargets(targets: readonly FileTreeTarget[], options: DeleteOptions) {
    return finishBeforeUndo(deleteTargetsAndRecord(targets, options));
  }

  function reportTrashOutcome(
    targets: readonly FileTreeTarget[],
    { trashed, failure, deleted }: ServerDeletion,
    settling: readonly FileTreeTarget[],
    unknown: boolean,
  ): void {
    offerDeleteUndo(trashed);
    if (failure === null) return;
    const cameBack = targets.filter((target) => !settling.includes(target));
    const named =
      cameBack.length > 0 && (deleted.length > 0 || unknown)
        ? notMovedToTrashDescription(cameBack)
        : undefined;
    if (unknown) {
      toastFileChangeFailure(
        failure.kind === 'refused' ? failure.message : unconfirmedFileChangeGuidance(),
        true,
        named,
      );
      return;
    }
    if (failure.kind === 'refused') {
      toastFileChangeFailure(failure.message, false, named);
      return;
    }
    const detail = resolveErrorMessage(failure.error, String(failure.error));
    toast.show({
      title: deleteFailedTitle(deletesTo),
      tone: 'error',
      description: named === undefined ? detail : deleteFailedDetail(detail, named),
    });
  }

  async function trashHeldTargets(
    targets: readonly FileTreeTarget[],
  ): Promise<readonly FileTreeTarget[]> {
    const deletion = await deleteTargetsOnServer(
      targets,
      { permanent: false },
      { inBackground: true },
    );
    const { brainLeft, unconfirmed, brain, failure, deleted } = deletion;
    if (brainLeft) {
      if (brain !== null)
        toastCutShort('trashed', deleted.length, targets.length, brain, unconfirmed);
      return [];
    }
    const failing = failure?.target;
    const unknown = failure !== null && !deleted.includes(failure.target) && failure.unconfirmed;
    const settling = targets.filter(
      (target) => deleted.includes(target) || (unknown && target === failing),
    );
    reportTrashOutcome(targets, deletion, settling, unknown);
    return settling;
  }

  async function trashAfterEarlierTrashes(
    targets: readonly FileTreeTarget[],
    earlier: Promise<readonly PendingTreeRemoval[]> | null,
  ): Promise<readonly FileTreeTarget[]> {
    if (earlier === null) return trashHeldTargets(targets);
    const requestScope = takeBrainRequestScope();
    const gone = await earlier;
    if (requestScope.signal.aborted) {
      const brain = brainNameOf(requestScope.brain);
      if (brain !== null) toastCutShort('trashed', 0, targets.length, brain);
      return [];
    }
    const covered = targets.filter((target) =>
      gone.some((removal) => removalCovers(removal, target)),
    );
    const remaining = targets.filter((target) => !covered.includes(target));
    return remaining.length === 0 ? covered : [...covered, ...(await trashHeldTargets(remaining))];
  }

  async function moveTargetsToTrashAtOnce(targets: readonly FileTreeTarget[]) {
    const held = new Map(
      targets.map(
        (target) =>
          [target, holdPendingTreeRemoval({ kind: target.kind, path: target.path })] as const,
      ),
    );
    const earlier = trashesTouching(targets);
    const done = finishBeforeUndo(trashAfterEarlierTrashes(targets, earlier)).catch(
      (err: unknown): readonly FileTreeTarget[] => {
        console.warn('[FileTree] delete failed:', err);
        toast.show({
          title: deleteFailedTitle(deletesTo),
          tone: 'error',
          description: resolveErrorMessage(err, String(err)),
        });
        return targets;
      },
    );
    trackTrash(targets, done);
    const settling = await done;
    for (const [target, row] of held) if (!settling.includes(target)) row.release();
    if (settling.length === 0) return;
    void rereadParentsOf(settling.map((target) => target.path)).then(() => {
      for (const target of settling) held.get(target)?.release();
    });
  }

  const moveTreePathsForHistory = useEffectEvent(async (moves: readonly TreeMove[]) => {
    for (const { from, to } of moves) {
      if (model.getItem(from) && !model.getItem(to)) model.move(from, to);
    }
    const claim = busyPlaces.claim(moves.flatMap(({ from, to }) => [from, to]));
    const { moved, failure, brainLeft, unconfirmed } = await releaseWhenSettled(
      claim,
      renameTreePaths(moves, { claim, resyncModel: true }),
    );
    if (brainLeft) return { moved, failure: null, unconfirmed: unconfirmed === true };
    return { moved, failure: failure === null ? null : messageText(failure.message) };
  });

  const trashTreeItemsForHistory = useEffectEvent(async (items: readonly TreeItem[]) => {
    const targets = items.map(
      (item): FileTreeTarget => ({
        kind: item.kind,
        path: item.path,
        name: item.path.slice(item.path.lastIndexOf('/') + 1),
      }),
    );
    const claim = busyPlaces.claim(targets.map(targetTreePath));
    const { brainLeft, unconfirmed, trashed, failure } = await releaseWhenSettled(
      claim,
      (claim.waitsFor ?? Promise.resolve()).then(() =>
        deleteTargetsOnServer(targets, { permanent: false }),
      ),
    );
    if (brainLeft) return { trashed, failure: null, unconfirmed };
    if (failure === null) return { trashed, failure: null };
    if (failure.unconfirmed) {
      refreshAfterUnconfirmedChange();
      return { trashed, failure: unconfirmedFileChangeGuidance() };
    }
    return {
      trashed,
      failure:
        failure.kind === 'refused'
          ? messageText(failure.message)
          : resolveErrorMessage(failure.error, String(failure.error)),
    };
  });

  const rereadFolderForPendingCreates = useEffectEvent((folderPath: string) => reread(folderPath));
  useEffect(
    () =>
      onPendingCreatesNeedFolderReread((folderPath) => rereadFolderForPendingCreates(folderPath)),
    [],
  );

  useEffect(
    () =>
      registerFileOpPerformer({
        move: (moves) => moveTreePathsForHistory(moves),
        trash: (items) => trashTreeItemsForHistory(items),
      }),
    [],
  );

  async function handleDeleteTargets(targets: FileTreeDeleteTarget[]) {
    const deleteTargets = targets.map((target) =>
      canonicalizeAssetTargetForDelete(target, documentsRef.current),
    );
    const firstTarget = deleteTargets[0];
    if (!firstTarget) return;

    const blockingConflicts = activeConflicts.filter((c) =>
      deleteTargets.some((t) => {
        if (c.documentPath === null) return false;
        if (t.kind === 'file') return c.documentPath === t.path;
        if (t.kind === 'folder') return c.documentPath.startsWith(`${t.path}/`);
        return false;
      }),
    );
    if (blockingConflicts.length > 0) {
      const sample = blockingConflicts.slice(0, 3).map((c) => c.file);
      const files = sample.join(', ');
      const overflow = blockingConflicts.length - sample.length;
      toast.show({
        scope: 'brain',
        title: deleteBlockedByConflictsTitle(deletesTo),
        tone: 'error',
        description:
          overflow > 0
            ? t`Resolve the conflict on ${files}, +${overflow} more first.`
            : t`Resolve the conflict on ${files} first.`,
      });
      return;
    }

    setDeleteRequest(null);
    if (deletesTo.to === 'project-trash') {
      await moveTargetsToTrashAtOnce(deleteTargets);
      return;
    }
    const claim = busyPlaces.claim(deleteTargets.map(targetTreePath));
    try {
      await releaseWhenSettled(claim, hardDeleteTargets(deleteTargets, { permanent: false }));
    } catch (err) {
      console.warn('[FileTree] delete failed:', err);
      toast.show({
        title: deleteFailedTitle(deletesTo),
        tone: 'error',
        description: resolveErrorMessage(err, String(err)),
      });
    }
  }

  useEffect(() => {
    return subscribeToFileTreeMenuActionDelete((target) => {
      const fileTreeTarget = fileTreeTargetFromNavigationTarget(target);
      if (fileTreeTarget) {
        if (!hasConfigPathSegment(fileTreeTarget.path)) {
          requestDeleteRef.current([fileTreeTarget]);
        }
        return;
      }
      warnUnsupportedMenuTarget('delete', target);
    });
  }, []);

  useEffect(() => {
    return subscribeToFileTreeMenuActionDuplicate((target) => {
      const fileTreeTarget = fileTreeTargetFromNavigationTarget(target);
      if (fileTreeTarget?.kind === 'asset') {
        void handleDuplicateTargetRef.current(fileTreeTarget);
        return;
      }
      if (!fileOpsRef.current.duplicate) return;
      if (fileTreeTarget) {
        void handleDuplicateTargetRef.current(fileTreeTarget);
        return;
      }
      warnUnsupportedMenuTarget('duplicate', target);
    });
  }, []);

  useEffect(() => {
    return subscribeToFileTreeMenuActionRename((target, nextName) => {
      const renameTarget = fileTreeTargetFromNavigationTarget(target);
      if (!renameTarget) {
        warnUnsupportedMenuTarget('rename', target);
        return;
      }

      if (nextName === undefined) {
        model.startRenaming(renameTarget.path);
        return;
      }
      const destination = inlineDestination(
        renameTarget.path,
        nextName,
        renameTarget.kind === 'folder',
      );
      if (!destination.ok) {
        toast.show({ title: pathInputError(destination), tone: 'error' });
        return;
      }
      const event: FileTreeRenameEvent = {
        sourcePath: renameTarget.path,
        destinationPath: destination.path,
        isFolder: renameTarget.kind === 'folder',
      };
      moveDialogRenameRow(event);
      void handleTreeRenameEvent(event);
    });
  }, [model]);

  function cancelCurrentHoverPrewarm() {
    const current = hoveredPrewarmDocRef.current;
    if (current) cancelHoverPrewarm(current);
    hoveredPrewarmDocRef.current = null;
  }

  function hasSameStemMarkdownSiblingRendered(treePath: string): boolean {
    const alternate = alternateMarkdownTreePath(treePath);
    if (!alternate) return false;
    const shadow = fileTreeHostRef.current?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    if (!shadow) return false;
    for (const row of shadow.querySelectorAll<HTMLElement>('[data-item-path]')) {
      if (row.dataset.itemPath === alternate) return true;
    }
    return false;
  }

  function handleTreeMouseMove(event: ReactMouseEvent<HTMLElement>) {
    const path = findTreeItemPath(event.nativeEvent);
    if (!path || path.endsWith('/')) {
      cancelCurrentHoverPrewarm();
      return;
    }
    const entry = documentsRef.current.find((item) => fileEntryToTreePath(item) === path);
    if (entry && isAssetEntry(entry)) {
      cancelCurrentHoverPrewarm();
      return;
    }
    if (entry && isDocumentEntry(entry) && isDocumentOverOpenByteLimit(entry.size)) {
      cancelCurrentHoverPrewarm();
      return;
    }
    if (hoveredPrewarmDocRef.current === path) return;
    cancelCurrentHoverPrewarm();
    hoveredPrewarmDocRef.current = path;
    scheduleHoverPrewarm(path, (nextPath) => prewarm(nextPath));
  }

  function startRenamingRow(path: string) {
    if (filesCover) {
      suppressSelectionRef.current = true;
      queueMicrotask(() => {
        suppressSelectionRef.current = false;
      });
    }
    model.startRenaming(path);
  }

  function handleTreeSelectionKeyDown({ nativeEvent }: ReactKeyboardEvent<HTMLElement>) {
    const mirrored = mirroredSelectionPathRef.current;
    if (mirrored === null || nativeEvent.defaultPrevented) return;
    const target = nativeEvent.composedPath()[0];
    if (!(target instanceof HTMLElement)) return;
    if (model.isSearchOpen()) {
      if (
        nativeEvent.key === 'Enter' &&
        !isNativeImeCompositionKey(nativeEvent) &&
        target.hasAttribute('data-file-tree-search-input') &&
        model.getFocusedPath() === mirrored
      )
        mirroredSelectionPathRef.current = null;
      return;
    }
    if (
      nativeEvent.shiftKey &&
      (nativeEvent.key === 'ArrowDown' || nativeEvent.key === 'ArrowUp') &&
      target.matches('button[data-item-path]') &&
      target.dataset.itemPath !== mirrored
    ) {
      const handler =
        target.dataset.fileTreeStickyRow === 'true' ? target.closest('[role="tree"]') : target;
      handler?.addEventListener(
        'keydown',
        (handled) => {
          if (
            handled === nativeEvent &&
            handled.defaultPrevented &&
            model.getFocusedPath() === mirrored
          ) {
            mirroredSelectionPathRef.current = null;
          }
        },
        { once: true },
      );
    }
  }

  function handleTreeClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey) return;
    const item = findTreeItemElement(event.nativeEvent);
    const isPinnedRow = item?.dataset.fileTreeStickyRow === 'true';
    if (event.altKey && !isPinnedRow) return;
    if (isEditableKeyboardTarget(event.nativeEvent.composedPath()[0] ?? null)) return;
    if (openFileTreeRowMenuOnTouch(event)) return;

    const nestPagePath = nestToggleRowPath(event.nativeEvent);
    if (nestPagePath !== null) {
      event.preventDefault();
      event.stopPropagation();
      const state = nestedRowsRef.current.get(nestPagePath);
      if (state?.kind === 'page')
        setExpandedNestPages((current) =>
          withNestPageExpanded(current, nestPagePath, !state.expanded),
        );
      return;
    }

    if (!item) {
      if (clickIsInTreeContentArea(event.nativeEvent)) {
        setCreationDirCleared(true);
      }
      return;
    }
    const rawPath = item.dataset.itemPath;
    if (!rawPath) return;

    const isFolder = item.dataset.itemType === 'folder';
    const path = isFolder ? folderPathToTreeDirectoryPath(rawPath) : rawPath;
    if (isPinnedRow) {
      if (
        isFolder &&
        !model.isSearchOpen() &&
        event.currentTarget.shadowRoot?.querySelector('input[data-item-rename-input]') === null
      ) {
        pinnedFolderClickRef.current = { event: event.nativeEvent, path };
      }
      return;
    }

    const wasSelected = item.getAttribute('aria-selected') === 'true';
    if (isFolder) {
      if (isFolderCaretClick(event.nativeEvent, item)) {
        event.preventDefault();
        event.stopPropagation();
        const directory = asDirectoryHandle(model.getItem(path));
        if (directory !== null) {
          if (directory.isExpanded()) {
            collapsedActiveAncestorsRef.current.add(path);
            directory.collapse();
            markHiddenOpenPageMirrored(model, activeTreePath, mirroredSelectionPathRef);
          } else {
            collapsedActiveAncestorsRef.current.delete(path);
            directory.expand();
          }
        }
        return;
      }
      if (localOnlyPathsRef.current.has(path)) return;
      if (isPendingCreatePath(path)) return;
      const folderPath = treeDirectoryPathToFolderPath(path);
      if (wasSelected) {
        if (model.getSelectedPaths().length !== 1) return;
        if (isSameHash(currentRoute(), hashFromFolderPath(folderPath))) {
          if (filesCover) queueMicrotask(() => notifySidebarFileSelected());
          return;
        }
      }
      queueMicrotask(() => navigateWithPulse({ kind: 'folder', folderPath }));
      return;
    }

    if (!wasSelected) {
      if (findEntryByTreePath(path, documentsRef.current)?.link?.unsupported) {
        pendingExactFileSelectionRef.current = { path, row: item };
        return;
      }
      if (
        hasSameStemMarkdownSiblingTreePath(path, treePathsRef.current) ||
        hasSameStemMarkdownSiblingRendered(path)
      ) {
        pendingExactFileSelectionRef.current = { path, row: item };
        setTimeout(() => activateTreePath(path, documentsRef.current, item), 0);
        return;
      }
      queueMicrotask(() => activateTreePath(path, documents, item));
      return;
    }
    if (model.getSelectedPaths().length !== 1) return;
    if (isSameHash(currentRoute(), hashFromDocOrArtifactName(path))) {
      if (filesCover) {
        const resolved = navigationTargetForDocument(path, undefined);
        queueMicrotask(() =>
          notifySidebarFileSelected(resolved.kind === 'doc' ? resolved.documentPath : null),
        );
      }
      return;
    }
    queueMicrotask(() => activateTreePath(path, documents, item));
  }

  function handleTreeDoubleClickCapture(event: ReactMouseEvent<HTMLElement>) {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (isEditableKeyboardTarget(event.target)) return;
    const item = findTreeItemElement(event.nativeEvent);
    if (!item || item.dataset.fileTreeStickyRow === 'true') return;
    if (item.dataset.itemType === 'folder') return;
    const tabId = previewTabIdForTreePath(item.dataset.itemPath, documentsRef.current, pages);
    if (tabId) requestPreviewTabPromotionForTab(tabId);
  }

  function handleEmptyExternalFileDragOver(event: ReactDragEvent<HTMLElement>) {
    if (!fileOps.upload) {
      if (fileOpsWaitForSetup() && isExternalFileDrag(event.nativeEvent)) event.preventDefault();
      return;
    }
    if (!isExternalFileDrag(event.nativeEvent)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
    setEmptyExternalFileDropActive(true);
  }

  function handleEmptyExternalFileDragLeave(event: ReactDragEvent<HTMLElement>) {
    const related = event.relatedTarget;
    if (related instanceof Node && event.currentTarget.contains(related)) return;
    setEmptyExternalFileDropActive(false);
  }

  function handleEmptyExternalFileDrop(event: ReactDragEvent<HTMLElement>) {
    if (!fileOps.upload) {
      event.preventDefault();
      if (fileOpsWaitForSetup() && isExternalFileDrag(event.nativeEvent))
        toast.show({ title: uploadsWhileSettingUpMessage(), tone: 'error' });
      return;
    }
    if (!isExternalFileDrag(event.nativeEvent)) return;
    const roots = captureExternalDrop(event.dataTransfer);
    if (roots.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    setEmptyExternalFileDropActive(false);
    void uploadExternalDrop(roots, '');
  }

  if (loading) {
    return <FileTreeSkeleton />;
  }

  const reconnectNotice = reconnecting
    ? relaunchInFlight
      ? t`Relaunching to install the update…`
      : t`Reconnecting…`
    : null;
  const serverUnreachable = error === couldNotReachServerTitle;

  if (documents.length === 0) {
    if (reconnectNotice !== null) {
      return (
        <div className="flex flex-1 items-center justify-center py-8">
          <span role="status" className="select-none text-muted-foreground text-sm">
            {reconnectNotice}
          </span>
        </div>
      );
    }
    if (error) {
      return (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 py-8">
          <span role="alert" className="text-destructive text-sm">
            {error}
          </span>
          {serverUnreachable ? <RestartServerButton /> : null}
        </div>
      );
    }
    return (
      <FileTreeEmptyState
        active={emptyExternalFileDropActive}
        onDragOver={handleEmptyExternalFileDragOver}
        onDragLeave={handleEmptyExternalFileDragLeave}
        onDrop={handleEmptyExternalFileDrop}
        onCreate={canEdit ? () => startCreating('file', '') : undefined}
      />
    );
  }

  const anyActionBusy = busySnapshot.claimed.length > 0;
  const deleteTargetsBusy =
    deleteRequest !== null &&
    anyTreePathOverlaps(busySnapshot.claimed, deleteRequest.targets.map(targetTreePath));
  const deleteTargetsMoved =
    deleteRequest !== null &&
    !deleteTargetsBusy &&
    ((deleteRequest.askedWhileBusy &&
      deleteRequest.targets.some((target) => !isTargetListed(target, documents))) ||
      deleteRequest.targets.some((target) =>
        targetReplaced(target, documents, documentsBeforeRemovals),
      ));
  const deleteUnavailableReason = deleteTargetsBusy
    ? t`This item is still being changed. You can confirm once that is done.`
    : deleteTargetsMoved
      ? t`This item was renamed or moved in the meantime. Close this and try again from its new name.`
      : null;
  const rowActionsBusy = (treePath: string) =>
    anyTreePathOverlaps(busySnapshot.claimed, [treePath]) ||
    busySnapshot.shown.has(treePath) ||
    isPendingCreatePath(treePath);
  const primaryDeleteTarget = deleteRequest?.targets[0] ?? null;
  let truncationNotice: string | null = null;
  if (truncatedShownCount !== null) {
    const formattedCount = new Intl.NumberFormat(i18n.locale).format(truncatedShownCount);
    truncationNotice = plural(truncatedShownCount, {
      one: 'Showing the first item in one folder — the rest of that folder is hidden.',
      other: `Showing the first ${formattedCount} items in one folder — the rest of that folder is hidden.`,
    });
  }
  return (
    <>
      <RenameLinkWarning
        onDismiss={() => {
          const host = fileTreeHostRef.current;
          const shadow = host?.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
          const row = shadow ? activeFileTreeRow(shadow) : null;
          if (row) {
            row.focus();
          } else if (host) {
            host.tabIndex = -1;
            host.addEventListener('blur', () => host.removeAttribute('tabindex'), { once: true });
            host.focus();
          }
        }}
      />
      <p aria-live="polite" aria-atomic="true" className="sr-only">
        {renameHint?.description}
      </p>
      {renameHint && <FileTreeRenameHint hint={renameHint} />}
      <FileStatusPopover
        rows={rowStatuses}
        ref={(host) => {
          fileTreeHostRef.current = host;
          if (host === null) return;
          for (const pending of [pendingCreateRef.current, committingCreateRef.current]) {
            if (pending !== null && pending.host === null) pending.host = host;
          }
          const unregister = registerFileOpTreeHost(host);
          return () => {
            unregister();
            fileTreeHostRef.current = null;
          };
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <PierreFileTree
          header={
            (error ||
              reconnectNotice !== null ||
              truncationNotice !== null ||
              searchNotice !== null) && (
              <>
                {reconnectNotice !== null ? (
                  <FileTreeHeaderNotice kind="reconnecting">{reconnectNotice}</FileTreeHeaderNotice>
                ) : (
                  error && (
                    <>
                      <FileTreeHeaderNotice kind="error">{error}</FileTreeHeaderNotice>
                      {serverUnreachable ? <RestartServerButton className="mx-2 mb-1" /> : null}
                    </>
                  )
                )}
                {truncationNotice !== null && (
                  <FileTreeHeaderNotice kind="info">{truncationNotice}</FileTreeHeaderNotice>
                )}
                {searchNotice !== null && (
                  <FileTreeHeaderNotice kind="info">{searchNotice}</FileTreeHeaderNotice>
                )}
              </>
            )
          }
          model={model}
          style={createFileTreeStyle(resolvedTheme, rowHeight)}
          {...{
            [FILE_TREE_CREATION_CLEARED_ATTR]: creationDirCleared ? '' : undefined,
            [FILE_TREE_SEARCH_EMPTY_ATTR]: searchShowsNoRows ? '' : undefined,
            [FILE_TREE_SEARCH_LOADING_ATTR]: searchLoading ? '' : undefined,
          }}
          data-state={anyActionBusy ? 'busy' : 'idle'}
          onKeyDownCapture={handleTreeSelectionKeyDown}
          onClick={(event) => {
            if (pinnedFolderClickRef.current?.event === event.nativeEvent) {
              pinnedFolderClickRef.current = null;
              return;
            }
            const item = findTreeItemElement(event.nativeEvent);
            if (
              item instanceof HTMLButtonElement &&
              item.dataset.itemPath === mirroredSelectionPathRef.current
            ) {
              mirroredSelectionPathRef.current = null;
            }
          }}
          onClickCapture={handleTreeClickCapture}
          onPointerOverCapture={noteFileTreePointer}
          onPointerDownCapture={noteFileTreePointer}
          onDoubleClickCapture={handleTreeDoubleClickCapture}
          onMouseMove={handleTreeMouseMove}
          onMouseLeave={cancelCurrentHoverPrewarm}
          renderContextMenu={(item, context) =>
            localOnlyPathsRef.current.has(item.path) ? (
              <LocalOnlyTreeMenu item={item} context={context} />
            ) : (
              <FileTreeMenu
                item={item}
                context={context}
                anyActionBusy={rowActionsBusy(
                  item.kind === 'directory' ? folderPathToTreeDirectoryPath(item.path) : item.path,
                )}
                workspace={workspace}
                handoff={handoff}
                model={model}
                onStartCreating={startCreating}
                onStartRenaming={startRenamingRow}
                onDuplicate={handleDuplicateTarget}
                onDelete={requestDelete}
                onExpandSubtree={expandSubtree}
                onCollapseSubtree={collapseSubtree}
                folderTreePaths={folderTreePaths}
                isAsset={assetTreePaths.has(item.path)}
                documents={documents}
                rowStatus={rowStatuses.get(item.path)}
                unlistedUpload={pendingUploadPaths.has(item.path)}
                syncedFolderActive={syncedFolderActive}
              />
            )
          }
        />
        {treeSearch.open ? (
          <p
            role="status"
            data-testid="file-tree-search-status"
            className={cn(
              'px-3.5 py-1 text-muted-foreground text-xs empty:sr-only empty:p-0',
              searchLoading && 'sr-only',
            )}
          >
            {searchStatus}
          </p>
        ) : null}
      </FileStatusPopover>
      <Confirmation
        open={!!deleteRequest}
        pending={false}
        onOpenChange={(open) => {
          if (!open) setDeleteRequest(null);
        }}
      >
        {deleteRequest && primaryDeleteTarget && (
          <DeleteConfirmationDialog
            {...buildTrashConfirmCopyWeb(deleteRequest.targets, {
              destination: deletesTo,
              entries: documents,
            })}
            isSubmitting={false}
            unavailableReason={deleteUnavailableReason}
            onDelete={() => handleDeleteTargets(deleteRequest.targets)}
          />
        )}
      </Confirmation>
    </>
  );
}

export function FileTreeEmptyState({
  active,
  onDragOver,
  onDragLeave,
  onDrop,
  onCreate,
}: {
  active: boolean;
  onDragOver: (event: ReactDragEvent<HTMLElement>) => void;
  onDragLeave: (event: ReactDragEvent<HTMLElement>) => void;
  onDrop: (event: ReactDragEvent<HTMLElement>) => void;
  onCreate: (() => void) | undefined;
}) {
  const { t } = useLingui();
  return (
    <section
      aria-label={t`File drop zone`}
      className={cn(
        'flex flex-1 flex-col items-center justify-center gap-3 rounded-md py-8',
        active && 'bg-primary/5 ring-2 ring-primary/70 ring-inset',
      )}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      <span className="file-tree-empty-text select-none text-sidebar-foreground/30 text-sm">
        <Trans>No files yet.</Trans>
      </span>
      {onCreate === undefined ? null : (
        <Button variant="link" size="sm" className="font-mono uppercase" onClick={onCreate}>
          <Trans>Create your first file</Trans>
        </Button>
      )}
    </section>
  );
}

function hasExpandedAncestry(path: string, expandedPaths: ReadonlySet<string>): boolean {
  return computeTreeAncestorPaths(path)
    .slice(0, -1)
    .every((ancestor) => expandedPaths.has(ancestor));
}

function targetReplaced(
  target: FileTreeDeleteTarget,
  documents: readonly FileEntry[],
  documentsBeforeRemovals: readonly FileEntry[],
): boolean {
  if (target.identity === undefined) return false;
  const now = targetIdentity(
    canonicalizeAssetTargetForDelete(target, documents),
    documentsBeforeRemovals,
  );
  return now.id !== target.identity.id || now.symlinkId !== target.identity.symlinkId;
}

function isTargetListed(target: FileTreeTarget, entries: readonly FileEntry[]): boolean {
  return entries.some((entry) => {
    if (target.kind === 'folder')
      return (
        (isFolderEntry(entry) && entry.path === target.path) ||
        fileEntryToTreePath(entry).startsWith(`${target.path}/`)
      );
    if (target.kind === 'asset') return isAssetEntry(entry) && entry.path === target.path;
    return isDocumentEntry(entry) && entry.documentPath === target.path;
  });
}

function targetTreePath(target: FileTreeTarget): string {
  return target.kind === 'folder' ? folderPathToTreeDirectoryPath(target.path) : target.path;
}

function findTreeItemPath(event: MouseEvent): string | null {
  return findTreeItemElement(event)?.dataset.itemPath ?? null;
}

function findTreeItemElement(event: MouseEvent): HTMLElement | null {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && entry.dataset.itemPath) {
      return entry;
    }
  }
  return null;
}

function isFolderCaretClick(event: MouseEvent, item: HTMLElement): boolean {
  for (const entry of event.composedPath()) {
    if (entry === item) return false;
    if (entry instanceof HTMLElement && entry.dataset.itemSection === 'icon') {
      return true;
    }
  }
  return false;
}

function findTreeVirtualizedRootElement(event: MouseEvent): HTMLElement | null {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && entry.matches('[data-file-tree-virtualized-root]')) {
      return entry;
    }
  }
  return null;
}

function resolveExternalFileDropTarget(event: MouseEvent): ExternalFileDropTarget | null {
  const item = findTreeItemElement(event);
  if (item) {
    const rawPath = item.dataset.itemPath;
    if (!rawPath) return null;
    const isFolder = item.dataset.itemType === 'folder';
    const parentDir = parentFolderPathForTreeItemDropTarget(rawPath, isFolder);
    return {
      parentDir,
      row: item,
      root: null,
    };
  }
  if (!clickIsInTreeContentArea(event)) return null;
  return {
    parentDir: '',
    row: null,
    root: findTreeVirtualizedRootElement(event),
  };
}

function clickIsInTreeContentArea(event: MouseEvent): boolean {
  for (const entry of event.composedPath()) {
    if (entry instanceof HTMLElement && entry.matches('[data-file-tree-virtualized-scroll]')) {
      return true;
    }
  }
  return false;
}

const FILE_TREE_SKELETON_ROW_WIDTHS = ['w-3/4', 'w-2/3', 'w-4/5', 'w-1/2', 'w-3/5', 'w-2/3'];

function activeFileTreeRow(shadow: ShadowRoot) {
  return shadow.querySelector<HTMLElement>('[role="treeitem"][tabindex="0"]');
}

function FileTreeSkeleton() {
  const { t } = useLingui();
  return (
    <div
      className="flex flex-1 flex-col gap-1 px-2 py-2"
      role="status"
      aria-busy="true"
      aria-label={t`Loading files`}
    >
      {FILE_TREE_SKELETON_ROW_WIDTHS.map((width, index) => (
        <div
          // biome-ignore lint/suspicious/noArrayIndexKey: fixed-length static decoration list
          key={index}
          className="flex h-6 items-center gap-2"
        >
          <Skeleton className="h-3 w-3 shrink-0 rounded-sm bg-sidebar-foreground/10" />
          <Skeleton className={`h-3 bg-sidebar-foreground/10 ${width}`} />
        </div>
      ))}
    </div>
  );
}

function FileTreeHeaderNotice({
  kind,
  children,
}: {
  kind: 'error' | 'info' | 'reconnecting';
  children: ReactNode;
}) {
  const Icon = kind === 'error' ? TriangleAlert : Info;
  const iconClassName = 'mt-0.5 size-3.5 shrink-0';
  return (
    <span
      role={kind === 'error' ? 'alert' : 'status'}
      className={cn(
        'mx-2 mb-1 flex items-start gap-1.5 rounded-md bg-muted/50 px-2 py-1.5 text-xs leading-snug',
        kind === 'error' ? 'text-destructive' : 'text-muted-foreground',
      )}
    >
      {kind === 'reconnecting' ? (
        <Spinner aria-hidden="true" icon={RefreshCw} className={iconClassName} />
      ) : (
        <Icon aria-hidden="true" className={iconClassName} />
      )}
      <span className="min-w-0">{children}</span>
    </span>
  );
}
