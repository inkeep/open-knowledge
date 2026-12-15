// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import {
  DIRECTORY_LEXICOGRAPHIC_ORDERS,
  DIRECTORY_SORT_ORDERS,
  type DirectoryLexicographicOrder,
  type DirectorySortOrder,
} from '@inkeep/openknowledge-core/namespace/order';
import type { SettingReading } from '@inkeep/openknowledge-core/settings';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  ChevronRight,
  Copy,
  FolderOpen,
  FolderPlus,
  FoldVertical,
  ListCollapse,
  PanelLeft,
  PanelLeftClose,
  PanelRight,
  PanelRightClose,
  Search,
  SquarePen,
  UnfoldVertical,
} from 'lucide-react';
import {
  type FC,
  type MouseEventHandler,
  type ReactElement,
  type ReactNode,
  type TouchEventHandler,
  use,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from 'react';
import { flushSync } from 'react-dom';
import { useListedCloudBrainName } from '@/cloud-web/use-listed-cloud-brain-name';
import { BrainCapacityMeter } from '@/components/BrainCapacityMeter';
import { ConflictsSection } from '@/components/ConflictsSection';
import {
  FILE_SIDEBAR_ID,
  FileSidebarFrame,
  FileSidebarRail,
  useFileSidebar,
} from '@/components/FileSidebarProvider';
import { FileTree, type FileTreeHandle } from '@/components/FileTree';
import { hasConfigPathSegment } from '@/components/file-tree-utils';
import {
  filesSettingNotice,
  subscribeToFilesSectionReveal,
} from '@/components/files-section-reveal-store';
import { FilesToolbarActionContext } from '@/components/files-toolbar-action';
import { OpenInAgentEmptySpaceSubmenu } from '@/components/handoff/OpenInAgentEmptySpaceSubmenu';
import {
  buildBrainScopedHandoffInput,
  useHandoffDispatch,
} from '@/components/handoff/useHandoffDispatch';
import { useInstalledAgents } from '@/components/handoff/useInstalledAgents';
import { createDirForNavigationTarget } from '@/components/navigation-targets';
import {
  SidebarToolbarButton as ToolbarButton,
  type SidebarToolbarButtonProps as ToolbarButtonProps,
} from '@/components/SidebarToolbarButton';
import { SkillsSidebarDock } from '@/components/SkillsSidebarDock';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { Separator } from '@/components/ui/base-separator';
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
} from '@/components/ui/base-sidebar';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { useShownBrain } from '@/lib/brain-scope';
import { BRAIN_SETUP_UNAVAILABLE_MESSAGE } from '@/lib/cloud-connection-copy';
import { copyFullPathWithToast } from '@/lib/copy-text-with-toast';
import { subscribeToCreateTopLevelFile } from '@/lib/create-file-events';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { resolveActiveTargetRelativePath } from '@/lib/file-menu-target-resolvers';
import { fileOpWaitsForSetupMessage } from '@/lib/file-op-gating';
import {
  fileOpForTarget,
  useFileOpsCapabilities,
  useFileOpsWaitForSetup,
} from '@/lib/file-ops-capability-store';
import {
  emitFileTreeMenuActionDelete,
  emitFileTreeMenuActionDuplicate,
  emitFileTreeMenuActionRename,
} from '@/lib/file-tree-menu-action-events';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { ProfilerBoundary } from '@/lib/perf';
import { revealInFileManagerLabel } from '@/lib/platform-labels';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { useShownBrainName } from '@/lib/shown-brain-listing';
import { physicalSide, useFileSidebarSide } from '@/lib/sidebar-side-store';
import { revealSyncedItem, useSyncedFolderActive } from '@/lib/synced-folder';
import { useBrain } from '@/lib/use-brain';
import { useDocumentDirection } from '@/lib/use-document-direction';
import { useSettingsLoadingReason } from '@/lib/use-settings-loading-reason';
import { cn } from '@/lib/utils';
import { editorMenuWithheld, setViewMenuState } from '@/lib/view-menu-state-store';
import { useSettingNote } from '@/settings/kit/setting-rows';
import { settingFileRepairMessage } from '@/settings/kit/unusable-setting-note';
import { useSetting, useSettingsRead } from '@/settings/root/use-setting';

const EMPTY_FOLDER_STATE: { folderCount: number; expandedCount: number } = {
  folderCount: 0,
  expandedCount: 0,
};

const FILE_SIDEBAR_MENU_ACTIONS = [
  'new-doc',
  'new-folder',
  'rename',
  'duplicate',
  'move-to-trash',
  'expand-all-tree',
  'collapse-all-tree',
  'toggle-sidebar',
] as const;

const SIDEBAR_INTERACTIVE_CONTROL_SELECTOR =
  'button, [role="button"], [role="menuitem"], input, textarea, select, a[href]';

export function isInteractiveSidebarControl(target: EventTarget | null): boolean {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return false;
  return target.closest(SIDEBAR_INTERACTIVE_CONTROL_SELECTOR) !== null;
}

function optsOutOfSidebarContextMenu(target: EventTarget | null): boolean {
  return (
    isInteractiveSidebarControl(target) &&
    target instanceof Element &&
    target.closest('[data-sidebar-root-context]') === null
  );
}

function isSingleTouchFileTreeRowEvent(event: { readonly nativeEvent: TouchEvent }): boolean {
  if (event.nativeEvent.touches.length !== 1) return false;
  let fileTreeRoot = false;
  let fileTreeRow = false;
  for (const entry of event.nativeEvent.composedPath()) {
    if (!(entry instanceof HTMLElement)) continue;
    if (entry.matches('[data-file-tree-virtualized-root]')) fileTreeRoot = true;
    if (entry.getAttribute('data-type') === 'item' && entry.getAttribute('role') === 'treeitem') {
      fileTreeRow = true;
    }
  }
  return fileTreeRoot && fileTreeRow;
}

export function FileSidebar() {
  return (
    <FileSidebarFrame>
      <ProfilerBoundary name="file-sidebar">
        <FileSidebarInner />
      </ProfilerBoundary>
    </FileSidebarFrame>
  );
}

function CloudBrainHeading({ brain, fallback }: { brain: CloudBrainRef; fallback: string }) {
  return useListedCloudBrainName(brain) ?? fallback;
}

const ToolbarDropdownTrigger: FC<ToolbarButtonProps> = ({ icon: Icon, label, ...props }) => {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon-sm" aria-label={label} {...props} />}
          />
        }
      >
        <Icon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
};

function SettingsLoadingMenuGroupTooltip({
  children,
  reason,
}: {
  children: ReactElement;
  reason: string | null;
}) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      {reason === null ? null : <TooltipContent>{reason}</TooltipContent>}
    </Tooltip>
  );
}

function choiceLabel(label: string, note: ReactNode, noteId: string) {
  return (
    <span>
      {label}
      {note && (
        <span
          id={noteId}
          aria-hidden="true"
          className="block max-w-xs whitespace-normal text-muted-foreground text-xs"
        >
          {note}
        </span>
      )}
    </span>
  );
}

function FileSidebarInner() {
  const { t } = useLingui();
  const fileOps = useFileOpsCapabilities();
  const folderWaitsForSetup = useFileOpsWaitForSetup() && !fileOps.createFolder;
  const newFolderHoldId = useId();
  const newFolderHold = folderWaitsForSetup
    ? { reason: t(BRAIN_SETUP_UNAVAILABLE_MESSAGE), reasonId: newFolderHoldId }
    : null;
  const filesToolbarAction = use(FilesToolbarActionContext);
  const { canEdit } = useDocumentAccess();
  const fileSidebarSide = useFileSidebarSide();
  const fileSidebarEdge = physicalSide(fileSidebarSide, useDocumentDirection());
  const settingsLoadingReasonId = useId();
  const [tree, setTree] = useState<FileTreeHandle | null>(null);

  const { activeTarget } = useDocumentContext();
  const baseCreateDir = createDirForNavigationTarget(activeTarget);
  const [treeCreationCleared, setTreeCreationCleared] = useState(false);
  const initialCreateDir = treeCreationCleared ? '' : baseCreateDir;

  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;

  const { state: sidebarState, toggleSidebar, setOpen, cover, dismissCover } = useFileSidebar();
  const isEmbedded = useIsEmbedded();

  const [folderState, setFolderState] = useState(EMPTY_FOLDER_STATE);

  useEffect(() => {
    if (tree === null) return;
    const sync = () => {
      setFolderState(tree.getFolderState());
      setTreeCreationCleared(tree.isCreationTargetCleared());
    };
    sync();
    return tree.subscribe(sync);
  }, [tree]);

  const startCreatingInView = useEffectEvent((kind: 'file' | 'folder', parentDir: string) => {
    if (sidebarState === 'collapsed') {
      flushSync(() => {
        setOpen(true);
      });
    }
    tree?.startCreating(kind, parentDir);
  });

  useEffect(
    () =>
      subscribeToCreateTopLevelFile((request) => {
        startCreatingInView(request.kind ?? 'file', request.initialDir ?? '');
      }),
    [],
  );
  const hasFolders = folderState.folderCount > 0;
  const allExpanded = hasFolders && folderState.expandedCount === folderState.folderCount;
  const noneExpanded = folderState.expandedCount === 0;

  const bridge = typeof window !== 'undefined' ? window.okDesktop : undefined;
  const shownBrain = useShownBrain();
  const shownBrainName = useShownBrainName();
  const workspace = useBrain();
  const offersSyncedReveal = useSyncedFolderActive() && workspace === null;
  const emptySpaceRevealAvailable = workspace !== null || offersSyncedReveal;
  const brainName =
    shownBrainName || workspace?.contentDir.split('/').filter(Boolean).pop() || t`Files`;
  const handoffInstallStates = useInstalledAgents().states;
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const emptySpaceHandoffInput = buildBrainScopedHandoffInput({ workspace });
  const hidden = useSetting('files.showHidden', filesSettingNotice(t`Hidden files`));
  const order = useSetting('files.sortOrder', filesSettingNotice(t`Sort by`));
  const names = useSetting('files.nameOrder', filesSettingNotice(t`Name order`));
  const reverse = useSetting('files.sortReverse', filesSettingNotice(t`Reverse order`));
  const {
    unreadable: [problem],
  } = useSettingsRead(['files.showHidden']);
  const loading = useSettingsLoadingReason();
  const { file, line, column } = problem ?? {};
  const repair =
    file &&
    (line === null || column === null
      ? t`The defaults are in effect. Fix or delete ${file}.`
      : t`The defaults are in effect. Fix line ${line}, column ${column} of ${file}, or delete the file.`);
  const reason = (choice: {
    readonly canChange: boolean;
    readonly answeredEntry?: SettingReading<unknown>;
  }) => {
    if (choice.canChange) return null;
    const blocked = choice.answeredEntry?.changeBlocked;
    return blocked ? t(settingFileRepairMessage(blocked)) : (repair ?? loading);
  };
  const deviceSettingsReason = hidden.state === 'not-served' ? null : reason(hidden);
  const sortChoices = [order, names, reverse].filter((choice) => choice.state !== 'not-served');
  const blockedSort = sortChoices.find((choice) => !choice.canChange);
  const sortReason = blockedSort ? reason(blockedSort) : null;
  const sortReasonId = useId();
  const hiddenNote = useSettingNote('files.showHidden', hidden.entry, t`Hidden files`);
  const orderNote = useSettingNote('files.sortOrder', order.entry, t`Sort by`);
  const nameNote = useSettingNote('files.nameOrder', names.entry, t`Name order`);
  const reverseNote = useSettingNote('files.sortReverse', reverse.entry, t`Reverse order`);
  const shownHiddenNote = hidden.canChange && hiddenNote;
  const shownReverseNote = reverse.canChange && reverseNote;
  const hiddenNoteId = useId();
  const orderNoteId = useId();
  const nameNoteId = useId();
  const reverseNoteId = useId();
  const [filesOpen, setFilesOpen] = useState(true);
  const coarsePointer = useCoarsePointer();
  useEffect(() => subscribeToFilesSectionReveal(() => setFilesOpen(true)), []);
  const showExpandAll = hasFolders && !allExpanded;
  const showCollapseAll = hasFolders && !noneExpanded;
  const showTreeStateSection = showExpandAll || showCollapseAll;
  const showHiddenFilesOption = hidden.state !== 'not-served';
  const showSortOptions = sortChoices.length > 0;
  const showTreeOptionsSections = showTreeStateSection || showHiddenFilesOption || showSortOptions;
  const treeOptionsEmpty = !cover && !showTreeOptionsSections;
  const [treeOptionsOpen, setTreeOptionsOpen] = useState(false);
  if (treeOptionsOpen && treeOptionsEmpty) setTreeOptionsOpen(false);
  const filesHeadingRef = useRef<HTMLButtonElement>(null);
  const suppressTreeMenuFocusRestoreRef = useRef(false);
  const suppressCreateMenuFocusRestoreRef = useRef(false);
  const menuOpeningTouch = useRef<number | null>(null);
  const handleCreateMenuFinalFocus = () => {
    if (!suppressCreateMenuFocusRestoreRef.current) return true;
    suppressCreateMenuFocusRestoreRef.current = false;
    return false;
  };

  const handleSidebarSurfaceContextMenu: MouseEventHandler<HTMLDivElement> = (event) => {
    if (optsOutOfSidebarContextMenu(event.target)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  const finishMenuOpeningTouch: TouchEventHandler<HTMLDivElement> = (event) => {
    if (
      !Array.from(event.changedTouches).some(
        (touch) => touch.identifier === menuOpeningTouch.current,
      )
    )
      return;
    menuOpeningTouch.current = null;
    if (event.type === 'touchend') event.preventDefault();
  };

  const handleEmptySpaceCreateFile = () => {
    if (!fileOps.createPage) return;
    suppressCreateMenuFocusRestoreRef.current = true;
    tree?.startCreating('file', '');
  };
  const handleEmptySpaceCreateFolder = () => {
    if (!fileOps.createFolder) return;
    suppressCreateMenuFocusRestoreRef.current = true;
    tree?.startCreating('folder', '');
  };
  const handleEmptySpaceReveal = () => {
    if (!bridge) return;
    if (workspace) {
      void bridge.shell.showItemInFolder(workspace.contentDir);
      return;
    }
    if (offersSyncedReveal) void revealSyncedItem({ kind: 'root' });
  };
  const handleEmptySpaceCopyFullPath = () => {
    if (!workspace) return;
    copyFullPathWithToast(workspace.contentDir);
  };
  const sortOrderLabels: Record<DirectorySortOrder, string> = {
    default: t`Folders first`,
    mixed: t`Files and folders mixed`,
    files_first: t`Files first`,
    type: t`File type`,
    modified: t`Last modified`,
    folders_nests_files: t`Folders first, nested files`,
  };
  const lexicographicLabels: Record<DirectoryLexicographicOrder, string> = {
    default: t`Natural`,
    upper: t`Uppercase first`,
    lower: t`Lowercase first`,
    unicode: t`Unicode`,
  };
  const handleEmptySpaceExpandAll = () => {
    tree?.expandAll();
  };
  const handleEmptySpaceCollapseAll = () => {
    tree?.collapseAll();
  };

  useEffect(() => {
    const snapshot = {
      canExpandAll: showExpandAll,
      canCollapseAll: showCollapseAll,
      sidebarVisible: sidebarState === 'expanded',
    };
    setViewMenuState(snapshot);
    bridge?.editor?.notifyViewMenuStateChanged?.(snapshot);
  }, [bridge, showExpandAll, showCollapseAll, sidebarState]);

  useEffect(() => {
    return subscribeLocalMenuAction(FILE_SIDEBAR_MENU_ACTIONS, (action) => {
      if (editorMenuWithheld()) return;
      const isConfigManagedTarget =
        activeTarget !== null &&
        hasConfigPathSegment(resolveActiveTargetRelativePath(activeTarget));
      const activeMutationKind = activeTarget?.kind === 'asset' ? 'asset' : 'file';
      switch (action) {
        case 'new-doc': {
          if (!fileOps.createPage || !tree) return;
          revealEditorBeforeActing();
          startCreatingInView('file', initialCreateDir);
          return;
        }
        case 'new-folder': {
          if (!fileOps.createFolder || !tree) return;
          revealEditorBeforeActing();
          startCreatingInView('folder', initialCreateDir);
          return;
        }
        case 'rename': {
          if (fileOps[fileOpForTarget('rename', activeMutationKind)] !== true) return;
          if (!activeTarget || isConfigManagedTarget) return;
          revealEditorBeforeActing();
          emitFileTreeMenuActionRename(activeTarget);
          return;
        }
        case 'duplicate': {
          if (!activeTarget || isConfigManagedTarget) return;
          if (activeTarget.kind !== 'asset' && !fileOps.duplicate) return;
          revealEditorBeforeActing();
          emitFileTreeMenuActionDuplicate(activeTarget);
          return;
        }
        case 'move-to-trash': {
          if (fileOps[fileOpForTarget('delete', activeMutationKind)] !== true) return;
          if (!activeTarget || isConfigManagedTarget) return;
          revealEditorBeforeActing();
          emitFileTreeMenuActionDelete(activeTarget);
          return;
        }
        case 'expand-all-tree': {
          revealEditorBeforeActing();
          tree?.expandAll();
          return;
        }
        case 'collapse-all-tree': {
          revealEditorBeforeActing();
          tree?.collapseAll();
          return;
        }
        case 'toggle-sidebar': {
          revealEditorBeforeActing();
          toggleSidebar();
          return;
        }
      }
    });
  }, [fileOps, tree, activeTarget, initialCreateDir, toggleSidebar]);

  const backLeads = cover && coarsePointer;
  const filesShown = backLeads || filesOpen;
  const brainHeading = (
    <span className="truncate text-sm font-normal text-muted-foreground">
      {shownBrain?.kind === 'cloud' ? (
        <CloudBrainHeading brain={shownBrain.brain} fallback={brainName} />
      ) : (
        brainName
      )}
    </span>
  );
  const backButton = (
    <Button
      ref={backLeads ? filesHeadingRef : undefined}
      data-files-back=""
      variant="ghost"
      size="icon-sm"
      aria-label={t`Back to editor`}
      title={t`Back to editor`}
      onClick={() => dismissCover()}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || isOverlayLayerOpen()) return;
        event.preventDefault();
        dismissCover();
      }}
    >
      {fileSidebarEdge === 'left' ? (
        <PanelLeftClose aria-hidden="true" />
      ) : (
        <PanelRightClose aria-hidden="true" />
      )}
    </Button>
  );

  return (
    <Sidebar
      side={fileSidebarEdge}
      id={FILE_SIDEBAR_ID}
      role="navigation"
      aria-label={t`File sidebar`}
      inert={sidebarState === 'collapsed'}
      className={cn(
        'absolute h-auto',
        'transition-[left,right,width,translate] ease-out motion-reduce:transition-none motion-reduce:duration-0 max-md:pointer-coarse:transition-none',
        'max-lg:data-[side=left]:group-data-[collapsible=offcanvas]:left-0 max-lg:data-[side=left]:group-data-[collapsible=offcanvas]:-translate-x-full max-lg:data-[side=right]:group-data-[collapsible=offcanvas]:right-0 max-lg:data-[side=right]:group-data-[collapsible=offcanvas]:translate-x-full',
        'group-data-[dragging=true]/file-sidebar:duration-0! group-data-[dragging=true]/file-sidebar:**:duration-0!',
        '*:data-[slot=sidebar-inner]:opacity-[calc(1-var(--sidebar-collapse-progress,0)*0.6)] *:data-[slot=sidebar-inner]:transition-opacity *:data-[slot=sidebar-inner]:duration-150 *:data-[slot=sidebar-inner]:ease-out motion-reduce:*:data-[slot=sidebar-inner]:transition-none',
        cover && 'inset-0 size-full transition-none',
      )}
    >
      {deviceSettingsReason ? (
        <span id={settingsLoadingReasonId} className="sr-only">
          {deviceSettingsReason}
        </span>
      ) : null}
      {sortReason ? (
        <span id={sortReasonId} className="sr-only">
          {sortReason}
        </span>
      ) : null}
      <ContextMenu
        onOpenChange={(open, { event }) => {
          menuOpeningTouch.current =
            open && event.type === 'touchstart' && 'changedTouches' in event
              ? (event.changedTouches.item(0)?.identifier ?? null)
              : null;
        }}
      >
        <ContextMenuTrigger
          render={
            <div // oxlint-disable-line jsx-a11y/no-static-element-interactions -- ContextMenuTrigger delegation surface — display:contents wrapper rendered as the trigger element. Keyboard equivalents live on the individual interactive controls inside (toolbar buttons, Pierre tree rows, sidebar rail); this wrapper has no perceivable interactive surface of its own. The onContextMenu handler delegates the button-target opt-out for the sidebar-wide context menu — same a11y semantics as the trigger's own div.
              className="contents"
              onContextMenu={handleSidebarSurfaceContextMenu}
            />
          }
          onTouchStart={(event) => {
            if (
              (event.touches.length === 1 && optsOutOfSidebarContextMenu(event.target)) ||
              isSingleTouchFileTreeRowEvent(event)
            ) {
              event.preventBaseUIHandler();
            }
          }}
          onTouchEndCapture={finishMenuOpeningTouch}
          onTouchCancelCapture={finishMenuOpeningTouch}
        >
          <SidebarContent>
            {cover ? null : <ConflictsSection />}
            <Collapsible
              open={filesShown}
              onOpenChange={setFilesOpen}
              className="group/files flex min-h-0 flex-col data-open:min-h-48 data-open:flex-1"
            >
              <SidebarGroup className="min-h-0 flex-1 px-0 pt-0">
                <SidebarGroupLabel
                  data-sidebar-brain-row=""
                  className={cn(
                    'h-11 shrink-0 gap-1 rounded-none',
                    cover && 'sticky top-0 z-10 bg-sidebar',
                  )}
                >
                  {backLeads ? (
                    <>
                      {backButton}
                      <div data-sidebar-root-context className="flex min-w-0 flex-1 items-center">
                        {brainHeading}
                      </div>
                    </>
                  ) : (
                    <CollapsibleTrigger
                      ref={filesHeadingRef}
                      data-sidebar-root-context
                      className="flex min-w-0 flex-1 items-center gap-1.5"
                    >
                      <ChevronRight className="size-4 shrink-0 text-tree-muted transition-transform group-data-open/files:rotate-90" />
                      {brainHeading}
                    </CollapsibleTrigger>
                  )}
                  {/* biome-ignore lint/a11y/useSemanticElements: same call as ui/base-button-group — a toolbar cluster is not a form-control set, so the semantic alternative would impose form-field semantics and chrome. */}
                  <div
                    role="group"
                    aria-label={t`Files toolbar`}
                    data-testid="sidebar-toolbar"
                    className={cn(
                      'flex items-center gap-0.5',
                      isElectronHost && '[&>*]:[-webkit-app-region:no-drag]',
                    )}
                  >
                    <DropdownMenu
                      disabled={treeOptionsEmpty}
                      open={treeOptionsOpen}
                      onOpenChange={setTreeOptionsOpen}
                    >
                      <ToolbarDropdownTrigger icon={ListCollapse} label={t`Tree view options`} />
                      {sidebarState === 'expanded' ? (
                        <DropdownMenuContent
                          align="end"
                          className="min-w-52"
                          data-testid="tree-options-menu"
                          finalFocus={
                            treeOptionsEmpty
                              ? filesHeadingRef
                              : () => {
                                  if (!suppressTreeMenuFocusRestoreRef.current) return true;
                                  suppressTreeMenuFocusRestoreRef.current = false;
                                  return false;
                                }
                          }
                        >
                          {showExpandAll ? (
                            <DropdownMenuItem onClick={() => tree?.expandAll()}>
                              <UnfoldVertical aria-hidden="true" />
                              <Trans>Expand all</Trans>
                            </DropdownMenuItem>
                          ) : null}
                          {showCollapseAll ? (
                            <DropdownMenuItem onClick={() => tree?.collapseAll()}>
                              <FoldVertical aria-hidden="true" />
                              <Trans>Collapse all</Trans>
                            </DropdownMenuItem>
                          ) : null}
                          {showHiddenFilesOption && (
                            <>
                              {showTreeStateSection ? <DropdownMenuSeparator /> : null}
                              <DropdownMenuGroup aria-label={t`Show`}>
                                <DropdownMenuLabel>
                                  <Trans>Show</Trans>
                                </DropdownMenuLabel>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <DropdownMenuCheckboxItem
                                        checked={hidden.value}
                                        onCheckedChange={(value) => hidden.set(value)}
                                        closeOnClick
                                        disabled={!hidden.canChange}
                                        aria-describedby={
                                          deviceSettingsReason
                                            ? settingsLoadingReasonId
                                            : shownHiddenNote
                                              ? hiddenNoteId
                                              : undefined
                                        }
                                        data-testid="tree-options-show-hidden-files"
                                      />
                                    }
                                  >
                                    {choiceLabel(t`Hidden files`, shownHiddenNote, hiddenNoteId)}
                                  </TooltipTrigger>
                                  {deviceSettingsReason && (
                                    <TooltipContent>{deviceSettingsReason}</TooltipContent>
                                  )}
                                </Tooltip>
                              </DropdownMenuGroup>
                            </>
                          )}
                          {showSortOptions && (
                            <>
                              {showTreeStateSection || showHiddenFilesOption ? (
                                <DropdownMenuSeparator />
                              ) : null}
                              <DropdownMenuSub>
                                <Tooltip>
                                  <TooltipTrigger
                                    render={
                                      <DropdownMenuSubTrigger
                                        disabled={sortChoices.every((choice) => !choice.canChange)}
                                        aria-describedby={sortReason ? sortReasonId : undefined}
                                        data-testid="tree-options-sort"
                                      />
                                    }
                                  >
                                    <Trans>Sort by</Trans>
                                  </TooltipTrigger>
                                  {sortReason && <TooltipContent>{sortReason}</TooltipContent>}
                                </Tooltip>
                                <DropdownMenuSubContent>
                                  {order.state !== 'not-served' && (
                                    <DropdownMenuRadioGroup
                                      aria-label={t`Sort by`}
                                      value={order.value}
                                    >
                                      {DIRECTORY_SORT_ORDERS.map((value) => {
                                        const note =
                                          value === order.value && order.canChange && orderNote;
                                        return (
                                          <DropdownMenuRadioItem
                                            key={value}
                                            value={value}
                                            onClick={() => order.set(value)}
                                            closeOnClick
                                            disabled={!order.canChange}
                                            aria-describedby={
                                              !order.canChange
                                                ? sortReasonId
                                                : note
                                                  ? orderNoteId
                                                  : undefined
                                            }
                                            data-testid={`tree-options-sort-${value}`}
                                          >
                                            {choiceLabel(sortOrderLabels[value], note, orderNoteId)}
                                          </DropdownMenuRadioItem>
                                        );
                                      })}
                                    </DropdownMenuRadioGroup>
                                  )}
                                  {order.state !== 'not-served' && names.state !== 'not-served' && (
                                    <DropdownMenuSeparator />
                                  )}
                                  {names.state !== 'not-served' && (
                                    <DropdownMenuGroup>
                                      <DropdownMenuLabel>
                                        <Trans>Name order</Trans>
                                      </DropdownMenuLabel>
                                      <DropdownMenuRadioGroup
                                        aria-label={t`Name order`}
                                        value={names.value}
                                      >
                                        {DIRECTORY_LEXICOGRAPHIC_ORDERS.map((value) => {
                                          const note =
                                            value === names.value && names.canChange && nameNote;
                                          return (
                                            <DropdownMenuRadioItem
                                              key={value}
                                              value={value}
                                              onClick={() => names.set(value)}
                                              closeOnClick
                                              disabled={!names.canChange}
                                              aria-describedby={
                                                !names.canChange
                                                  ? sortReasonId
                                                  : note
                                                    ? nameNoteId
                                                    : undefined
                                              }
                                              data-testid={`tree-options-sort-names-${value}`}
                                            >
                                              {choiceLabel(
                                                lexicographicLabels[value],
                                                note,
                                                nameNoteId,
                                              )}
                                            </DropdownMenuRadioItem>
                                          );
                                        })}
                                      </DropdownMenuRadioGroup>
                                    </DropdownMenuGroup>
                                  )}
                                  {reverse.state !== 'not-served' &&
                                    (order.state !== 'not-served' ||
                                      names.state !== 'not-served') && <DropdownMenuSeparator />}
                                  {reverse.state !== 'not-served' && (
                                    <DropdownMenuCheckboxItem
                                      checked={reverse.value}
                                      onCheckedChange={(value) => reverse.set(value)}
                                      closeOnClick
                                      disabled={!reverse.canChange}
                                      aria-describedby={
                                        !reverse.canChange
                                          ? sortReasonId
                                          : shownReverseNote
                                            ? reverseNoteId
                                            : undefined
                                      }
                                      data-testid="tree-options-sort-reverse"
                                    >
                                      {choiceLabel(
                                        t`Reverse order`,
                                        shownReverseNote,
                                        reverseNoteId,
                                      )}
                                    </DropdownMenuCheckboxItem>
                                  )}
                                </DropdownMenuSubContent>
                              </DropdownMenuSub>
                            </>
                          )}
                          {cover ? (
                            <>
                              {showTreeOptionsSections ? <DropdownMenuSeparator /> : null}
                              <DropdownMenuGroup>
                                <DropdownMenuItem
                                  data-files-hide=""
                                  onClick={() => {
                                    suppressTreeMenuFocusRestoreRef.current = true;
                                    setOpen(false);
                                    dismissCover();
                                  }}
                                >
                                  {fileSidebarEdge === 'left' ? (
                                    <PanelLeft aria-hidden="true" />
                                  ) : (
                                    <PanelRight aria-hidden="true" />
                                  )}
                                  <span>
                                    <Trans>Hide Files</Trans>
                                  </span>
                                </DropdownMenuItem>
                              </DropdownMenuGroup>
                            </>
                          ) : null}
                        </DropdownMenuContent>
                      ) : null}
                    </DropdownMenu>
                    <ToolbarButton
                      icon={Search}
                      label={t`Search files`}
                      disabled={tree === null}
                      onClick={() => tree?.openSearch()}
                    />
                    {canEdit ? (
                      <ToolbarButton
                        icon={SquarePen}
                        label={t`New file`}
                        disabled={!fileOps.createPage}
                        onClick={() => tree?.startCreating('file', initialCreateDir)}
                        shortcutId="new-item"
                      />
                    ) : null}
                    {canEdit ? (
                      <ToolbarButton
                        icon={FolderPlus}
                        label={t`New folder`}
                        disabled={!fileOps.createFolder && !folderWaitsForSetup}
                        hold={newFolderHold}
                        onClick={() => tree?.startCreating('folder', initialCreateDir)}
                      />
                    ) : null}
                    {filesToolbarAction}
                  </div>
                  {cover && !backLeads ? (
                    <>
                      <Separator
                        orientation="vertical"
                        className="mx-0.5 h-4 shrink-0 data-vertical:self-center"
                      />
                      {backButton}
                    </>
                  ) : null}
                </SidebarGroupLabel>
                <CollapsibleContent className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <FileTree ref={setTree} />
                </CollapsibleContent>
              </SidebarGroup>
            </Collapsible>
            {cover ? <ConflictsSection /> : null}
            <SkillsSidebarDock filesOpen={filesShown} />
          </SidebarContent>
          <SidebarFooter className="px-0 empty:hidden">
            <BrainCapacityMeter />
          </SidebarFooter>
          <FileSidebarRail
            enableToggle={false}
            enableDrag={!(isEmbedded && sidebarState === 'collapsed')}
            direction={fileSidebarEdge === 'left' ? 'right' : 'left'}
          />
        </ContextMenuTrigger>
        <ContextMenuContent className="min-w-52" finalFocus={handleCreateMenuFinalFocus}>
          {canEdit ? (
            <>
              <ContextMenuItem
                disabled={!fileOps.createPage}
                onClick={handleEmptySpaceCreateFile}
                data-testid="empty-space-menu-new-file"
              >
                <SquarePen aria-hidden="true" />
                <Trans>New file</Trans>
              </ContextMenuItem>
              <ContextMenuItem
                disabled={!fileOps.createFolder}
                onClick={handleEmptySpaceCreateFolder}
                aria-label={
                  folderWaitsForSetup ? fileOpWaitsForSetupMessage('createFolder') : undefined
                }
                data-testid="empty-space-menu-new-folder"
              >
                <FolderPlus aria-hidden="true" />
                <span className="flex-1">
                  <Trans>New folder</Trans>
                </span>
                {folderWaitsForSetup ? (
                  <span aria-hidden="true" className="ms-2 text-muted-foreground text-xs">
                    {t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)}
                  </span>
                ) : null}
              </ContextMenuItem>
              <ContextMenuSeparator />
            </>
          ) : null}
          {bridge ? (
            <ContextMenuItem
              disabled={!emptySpaceRevealAvailable}
              onClick={handleEmptySpaceReveal}
              data-testid="empty-space-menu-reveal-in-finder"
              aria-label={
                emptySpaceRevealAvailable
                  ? revealInFileManagerLabel(bridge.platform)
                  : t`${revealInFileManagerLabel(bridge.platform)}, No workspace`
              }
            >
              <FolderOpen aria-hidden="true" />
              <span className="flex-1">{revealInFileManagerLabel(bridge.platform)}</span>
              {!emptySpaceRevealAvailable ? (
                <span aria-hidden="true" className="ml-2 text-muted-foreground text-xs">
                  <Trans>No workspace</Trans>
                </span>
              ) : null}
            </ContextMenuItem>
          ) : null}
          <OpenInAgentEmptySpaceSubmenu
            input={emptySpaceHandoffInput}
            installStates={handoffInstallStates}
            dispatch={dispatchHandoff}
          />
          <ContextMenuItem
            disabled={!workspace}
            onClick={handleEmptySpaceCopyFullPath}
            data-testid="empty-space-menu-copy-full-path"
            aria-label={workspace ? t`Copy full path` : t`Copy full path, No workspace`}
          >
            <Copy aria-hidden="true" />
            <span className="flex-1">
              <Trans>Copy full path</Trans>
            </span>
            {!workspace ? (
              <span aria-hidden="true" className="ml-2 text-muted-foreground text-xs">
                <Trans>No workspace</Trans>
              </span>
            ) : null}
          </ContextMenuItem>
          {hidden.state !== 'not-served' && (
            <>
              <ContextMenuSeparator />
              <ContextMenuGroup>
                <SettingsLoadingMenuGroupTooltip reason={deviceSettingsReason}>
                  <div>
                    <ContextMenuCheckboxItem
                      checked={hidden.value}
                      onCheckedChange={(value) => {
                        if (hidden.canChange) hidden.set(value);
                      }}
                      aria-disabled={deviceSettingsReason ? true : undefined}
                      closeOnClick={deviceSettingsReason === null}
                      className="aria-disabled:opacity-50"
                      aria-describedby={deviceSettingsReason ? settingsLoadingReasonId : undefined}
                      data-testid="empty-space-menu-show-hidden-files"
                    >
                      <Trans>Show hidden files</Trans>
                    </ContextMenuCheckboxItem>
                  </div>
                </SettingsLoadingMenuGroupTooltip>
              </ContextMenuGroup>
            </>
          )}
          {showTreeStateSection ? <ContextMenuSeparator /> : null}
          {showExpandAll ? (
            <ContextMenuItem
              onClick={handleEmptySpaceExpandAll}
              data-testid="empty-space-menu-expand-all"
            >
              <UnfoldVertical aria-hidden="true" />
              <Trans>Expand all</Trans>
            </ContextMenuItem>
          ) : null}
          {showCollapseAll ? (
            <ContextMenuItem
              onClick={handleEmptySpaceCollapseAll}
              data-testid="empty-space-menu-collapse-all"
            >
              <FoldVertical aria-hidden="true" />
              <Trans>Collapse all</Trans>
            </ContextMenuItem>
          ) : null}
        </ContextMenuContent>
      </ContextMenu>
    </Sidebar>
  );
}
