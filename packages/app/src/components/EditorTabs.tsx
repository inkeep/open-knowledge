// oxlint-disable ok/no-raw-html-interactive-element -- pre-rule backlog — file uses raw <button>/<input>/<textarea> awaiting shadcn migration; tracked at https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-html-interactive-element

// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { useDndContext } from '@dnd-kit/core';
import { horizontalListSortingStrategy, SortableContext, useSortable } from '@dnd-kit/sortable';
import {
  isManagedArtifactDocName,
  parseExternalSkillDocName,
} from '@inkeep/openknowledge-core/constants/cc1';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  AlertTriangle,
  CopyX,
  PanelLeft,
  PanelRight,
  PinIcon,
  PlusIcon,
  SquareArrowOutUpRight,
  Trash2,
  XIcon,
} from 'lucide-react';
import {
  Fragment,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
  type Ref,
  type TouchEventHandler,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import {
  type EditorTabFileTarget,
  EditorTabTargetMenuItems,
} from '@/components/EditorTabTargetMenuItems';
import { useBrainEditAccess } from '@/components/empty-state/use-brain-edit-access';
import { useNewTabCreatesFile } from '@/components/empty-state/use-empty-tab-offers-only-new-file';
import { FileTargetRenameDialog } from '@/components/FileTargetRenameDialog';
import {
  SkillContextMenuItems,
  SkillFileContextMenuItems,
  useSkillActions,
} from '@/components/skill-actions';
import { UserText } from '@/components/UserText';
import { Button } from '@/components/ui/base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import { Kbd } from '@/components/ui/kbd';
import { isBlobRunnerNewTabId, useDocumentContext } from '@/editor/DocumentContext';
import {
  brainSkillTabParts,
  documentTabExtension,
  filterClosableTabIds,
  getDocumentTabFolderHints,
  hidesDocumentTabExtension,
  parseEditorTabId,
  showsSkillChrome,
  tabIdForNavigationTarget,
  tabParts,
} from '@/editor/editor-tabs';
import { useDocConflict } from '@/hooks/use-conflicts';
import { skillFileForDocName } from '@/hooks/use-reconcile-skill-tabs';
import { useSkills } from '@/hooks/use-skills';
import { emitCreateUntitledFile } from '@/lib/create-file-events';
import { emitFileTreeMenuActionRename } from '@/lib/file-tree-menu-action-events';
import { matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';
import { skillEntryLiveDocName } from '@/lib/managed-artifact-doc-name';
import { openDocInNoteWindow } from '@/lib/open-note-window';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { sessionTabsHostHasFocus } from '@/lib/session-tabs-host';
import { useStudioDocNames } from '@/lib/studio-doc-views';
import { cn } from '@/lib/utils';
import {
  type EditorTabDragData,
  findEditorTabElement,
  getSortableTabClassName,
  getSortableTabKeyDownAction,
  getSortableTabStyle,
  getTabCloseButtonClass,
  getTabCloseButtonTabIndex,
  getTabTitleOverflowClassName,
  shouldOpenTabContextMenu,
  TAB_SELECTED_SURFACE_CLASS,
} from './editor-tabs-chrome';
import { usePageList } from './PageListContext';
import { scrollTabStripOnWheel } from './tab-strip-wheel';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/base-tooltip';

const TAB_BASE_CLASS =
  'group @container/tab relative flex h-7 pointer-coarse:h-9 min-w-32 pointer-coarse:min-w-26 max-w-48 grow-0 basis-(--ok-tab-basis) shrink cursor-grab items-center overflow-hidden border border-transparent font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:ring-inset active:cursor-grabbing';
const TAB_ACTIVE_CLASS = `z-10 rounded-md ${TAB_SELECTED_SURFACE_CLASS}`;
const TAB_ACTIVE_UNFOCUSED_CLASS =
  'z-10 rounded-md bg-sidebar-hover text-sidebar-hover-muted-foreground';
const TAB_INACTIVE_CLASS =
  'rounded-md text-muted-foreground hover:bg-sidebar-hover hover:text-sidebar-hover-foreground focus-visible:bg-sidebar-hover focus-visible:text-sidebar-hover-foreground';
const TAB_BUTTON_CLASS =
  'flex h-full min-w-0 flex-1 cursor-pointer items-center overflow-hidden pl-3 pr-1.5 text-left text-1sm outline-none @max-[5rem]/tab:pl-2';

function tabShellClassName(isActive: boolean, isFocusedPane: boolean): string {
  if (!isActive) return cn(TAB_BASE_CLASS, TAB_INACTIVE_CLASS);
  return cn(TAB_BASE_CLASS, isFocusedPane ? TAB_ACTIVE_CLASS : TAB_ACTIVE_UNFOCUSED_CLASS);
}

function tabTitleClassName(isActive: boolean, isPreview: boolean): string {
  return cn(TAB_BUTTON_CLASS, isActive && 'font-semibold', isPreview && 'italic');
}

function scrollTabStripTo(scrollContainer: HTMLElement, tab: HTMLElement): void {
  const strip = scrollContainer.getBoundingClientRect();
  const { left, right, width } = tab.getBoundingClientRect();
  scrollContainer.style.setProperty(
    '--tabs-reveal-room',
    `${Math.max(0, (strip.width - width) / 2)}px`,
  );
  const clearance =
    Number.parseFloat(getComputedStyle(scrollContainer).scrollPaddingInlineStart) || 0;
  const hiddenLeft = strip.left + clearance - left;
  const hiddenRight = right - (strip.right - clearance);
  if (hiddenLeft > 0) scrollContainer.scrollLeft -= hiddenLeft;
  else if (hiddenRight > 0) scrollContainer.scrollLeft += hiddenRight;
}

function syncTabOverflowFade(scrollContainer: HTMLElement): void {
  const scrollRange = Math.max(0, scrollContainer.scrollWidth - scrollContainer.clientWidth);
  const offset = scrollContainer.scrollLeft;
  const logicalOffset = scrollContainer.matches(':dir(rtl)') ? -offset : offset;
  const hiddenAtStart = Math.min(scrollRange, Math.max(0, Math.round(logicalOffset)));
  scrollContainer.style.setProperty('--tabs-hidden-at-start', `${hiddenAtStart}px`);
  scrollContainer.style.setProperty('--tabs-hidden-at-end', `${scrollRange - hiddenAtStart}px`);
  scrollContainer.toggleAttribute('data-overflowing', scrollRange > 0);
}

function hasTabShortcutModifier(event: globalThis.KeyboardEvent): boolean {
  return event.metaKey || event.ctrlKey;
}

const TAB_SHORTCUT_HINT_DELAY_MS = 1000;
const EMPTY_SKILL_NAME_SET: ReadonlySet<string> = new Set();

function shortcutDigitForIndex(index: number, tabCount: number): string | null {
  if (index < 0 || index >= tabCount) return null;
  if (index < 8) return String(index + 1);
  return index === tabCount - 1 ? '9' : null;
}

function tabAriaKeyShortcutsForIndex(index: number, tabCount: number): string | undefined {
  const shortcutDigit = shortcutDigitForIndex(index, tabCount);
  if (!shortcutDigit) return undefined;
  return [`Meta+${shortcutDigit}`, `Control+${shortcutDigit}`].join(' ');
}

function jumpTabIndexFromShortcut(
  event: globalThis.KeyboardEvent,
  tabCount: number,
): number | null {
  if (!hasTabShortcutModifier(event) || event.altKey || event.shiftKey) return null;
  if (!/^[1-9]$/.test(event.key)) return null;
  const digit = Number(event.key);
  if (digit === 9) return tabCount > 0 ? tabCount - 1 : null;
  const index = digit - 1;
  return index < Math.min(8, tabCount) ? index : null;
}

function TabShortcutHint({ value }: { value: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="editor-tab-shortcut-hint"
      className="mr-1 flex h-5 w-fit shrink-0 items-center justify-center font-mono tabular-nums @max-[5rem]/tab:hidden"
    >
      <Kbd className="px-0.5 text-[10px]">{`⌘${value}`}</Kbd>
    </span>
  );
}

function assignTabRef(ref: Ref<HTMLDivElement> | undefined, node: HTMLDivElement | null) {
  if (typeof ref === 'function') ref(node);
  else if (ref && 'current' in ref) ref.current = node;
}

function useComposedTabRef(
  setNodeRef: (node: HTMLElement | null) => void,
  outerRef: Ref<HTMLDivElement> | undefined,
) {
  'use memo';
  return (node: HTMLDivElement | null) => {
    setNodeRef(node);
    assignTabRef(outerRef, node);
  };
}

function SortableTab({
  activateFromKeyboard,
  children,
  className,
  dropIndicatorSide,
  label,
  paneId,
  splittable,
  tabId,
  onKeyDown,
  ref: outerRef,
  style: outerStyle,
  ...rest
}: {
  activateFromKeyboard?: () => void;
  dropIndicatorSide?: 'before' | 'after';
  label: string;
  paneId: string;
  splittable: boolean;
  tabId: string;
  ref?: Ref<HTMLDivElement>;
} & HTMLAttributes<HTMLDivElement>) {
  const { attributes, listeners, rect, setNodeRef, transform, transition, isDragging } =
    useSortable({
      animateLayoutChanges: () => false,
      id: tabId,
      data: {
        kind: 'editor-tab',
        paneId,
        tabId,
        splittable,
        label,
      } satisfies EditorTabDragData,
      transition: null,
    });
  const style = getSortableTabStyle({
    activeWidth: rect.current?.width,
    disableMovement: true,
    isDragging,
    outerStyle,
    transform,
    transition,
  });
  const composedRef = useComposedTabRef(setNodeRef, outerRef);
  const sortableKeyDown = listeners?.onKeyDown;
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    onKeyDown?.(event);
    if (!event.defaultPrevented && shouldOpenTabContextMenu(event)) {
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      event.currentTarget.dispatchEvent(
        new MouseEvent('contextmenu', {
          bubbles: true,
          cancelable: true,
          clientX: rect.left + Math.min(rect.width / 2, 16),
          clientY: rect.top + rect.height / 2,
          view: window,
        }),
      );
      return;
    }
    const action = getSortableTabKeyDownAction({
      event,
      hasKeyboardActivation: Boolean(activateFromKeyboard),
      isDragging,
    });
    if (action === 'ignore') return;
    if (action === 'activate-tab' && activateFromKeyboard) {
      event.preventDefault();
      activateFromKeyboard();
      return;
    }
    sortableKeyDown?.(event);
  }
  return (
    // oxlint-disable-next-line jsx-a11y/no-static-element-interactions -- dnd-kit attributes inject role and tabIndex; this composes the sortable key listener.
    <div
      ref={composedRef}
      data-editor-tab-sortable=""
      data-editor-pane-id={paneId}
      data-editor-tab-id={tabId}
      className={getSortableTabClassName({ className, isDragging })}
      style={style}
      {...rest}
      {...attributes}
      {...listeners}
      onKeyDown={handleKeyDown}
    >
      {children}
      {dropIndicatorSide ? (
        <span
          aria-hidden="true"
          data-editor-tab-drop-indicator={dropIndicatorSide}
          className={cn(
            'pointer-events-none absolute inset-y-1 z-30 w-0.5 rounded-full bg-primary',
            dropIndicatorSide === 'before' ? 'left-0' : 'right-0',
          )}
        />
      ) : null}
    </div>
  );
}

function tabIdsOtherThan(tabIds: readonly string[], tabId: string): string[] {
  return tabIds.filter((openTabId) => openTabId !== tabId);
}

function OpenTabInNewWindowItem({ docName }: { docName: string }) {
  const path = usePageList().documentIndex.pathOf(docName);
  if (path === undefined) return null;
  return (
    <ContextMenuItem
      data-testid="editor-tab-context-open-in-new-window"
      onClick={() => {
        void openDocInNoteWindow(path, 'tab-menu');
      }}
    >
      <SquareArrowOutUpRight aria-hidden="true" />
      <Trans>Open in New Window</Trans>
    </ContextMenuItem>
  );
}

function EditorTabContextMenu({
  canSplit = true,
  children,
  closeTab,
  closeTabs,
  canPin = true,
  docExt,
  folderPath,
  isPreview = false,
  openTabs,
  pinTab,
  pinnedTabIds,
  promoteTab,
  splitTab,
  skillMenuItems,
  tabLabel,
  tabId,
  target,
  renameName,
  unpinTab,
}: {
  children: ReactElement;
  canPin?: boolean;
  canSplit?: boolean;
  docExt?: string;
  closeTab: (tabId: string) => void;
  closeTabs: (tabIds: readonly string[]) => void;
  folderPath?: string;
  isPreview?: boolean;
  openTabs: readonly string[];
  pinTab: (tabId: string) => void;
  pinnedTabIds: readonly string[];
  promoteTab: (tabId: string) => void;
  splitTab: (tabId: string, side: 'left' | 'right', label: string) => void;
  skillMenuItems?: ReactNode;
  tabLabel: string;
  tabId: string;
  target?: EditorTabFileTarget;
  renameName?: string;
  unpinTab: (tabId: string) => void;
}) {
  const { t } = useLingui();
  const [renameOpen, setRenameOpen] = useState(false);
  const [openedByTouch, setOpenedByTouch] = useState(false);
  const menuOpeningTouch = useRef<number | null>(null);
  const isPinned = canPin && pinnedTabIds.includes(tabId);
  const otherTabIds = filterClosableTabIds(tabIdsOtherThan(openTabs, tabId), pinnedTabIds);
  const closableTabIds = filterClosableTabIds(openTabs, pinnedTabIds);
  const canMoveToNewPane = canSplit && openTabs.length > 1;
  const parsedTab = parseEditorTabId(tabId);
  const popOutDocName =
    parsedTab.kind === 'doc' && target && typeof window !== 'undefined' && window.okDesktop
      ? parsedTab.docName
      : null;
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

  return (
    <>
      <ContextMenu
        onOpenChange={(open, { event }) => {
          if (open) setOpenedByTouch(event.type === 'touchstart');
          menuOpeningTouch.current =
            open && event.type === 'touchstart' && 'changedTouches' in event
              ? (event.changedTouches.item(0)?.identifier ?? null)
              : null;
        }}
      >
        <ContextMenuTrigger
          render={children}
          onTouchEndCapture={finishMenuOpeningTouch}
          onTouchCancelCapture={finishMenuOpeningTouch}
        />
        <ContextMenuContent className="min-w-56">
          <ContextMenuGroup>
            {openedByTouch && folderPath !== undefined && (
              <ContextMenuLabel className="break-all">
                {folderPath === '' ? (
                  t`Brain root`
                ) : (
                  <UserText translate="no">{folderPath}</UserText>
                )}
              </ContextMenuLabel>
            )}
            <ContextMenuItem disabled={isPinned} onClick={() => closeTab(tabId)}>
              <XIcon aria-hidden="true" />
              <Trans>Close</Trans>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={otherTabIds.length === 0}
              onClick={() => {
                closeTabs(otherTabIds);
              }}
            >
              <CopyX aria-hidden="true" />
              <Trans>Close others</Trans>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={closableTabIds.length === 0}
              data-testid="editor-tab-context-close-all"
              onClick={() => {
                closeTabs(closableTabIds);
              }}
            >
              <Trash2 aria-hidden="true" />
              {pinnedTabIds.length ? <Trans>Close all unpinned</Trans> : <Trans>Close all</Trans>}
            </ContextMenuItem>
          </ContextMenuGroup>
          {target || skillMenuItems ? (
            <>
              <ContextMenuSeparator />
              {target ? (
                <EditorTabTargetMenuItems
                  docExt={docExt}
                  target={target}
                  onRename={() => setRenameOpen(true)}
                />
              ) : null}
              {skillMenuItems}
            </>
          ) : null}
          {isPreview && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                data-testid="editor-tab-context-keep-open"
                onClick={() => promoteTab(tabId)}
              >
                <PinIcon aria-hidden="true" />
                <Trans>Keep open</Trans>
              </ContextMenuItem>
            </>
          )}
          {canPin && (
            <>
              <ContextMenuSeparator />
              <ContextMenuItem
                data-testid="editor-tab-context-pin-toggle"
                onClick={() => (isPinned ? unpinTab(tabId) : pinTab(tabId))}
              >
                <PinIcon aria-hidden="true" />
                {isPinned ? <Trans>Unpin tab</Trans> : <Trans>Pin tab</Trans>}
              </ContextMenuItem>
            </>
          )}
          <ContextMenuSeparator />
          <ContextMenuGroup>
            <ContextMenuItem
              disabled={!canMoveToNewPane}
              data-testid="editor-tab-context-split-left"
              onClick={() => splitTab(tabId, 'left', tabLabel)}
            >
              <PanelLeft aria-hidden="true" />
              <Trans>Move to new pane left</Trans>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canMoveToNewPane}
              data-testid="editor-tab-context-split-right"
              onClick={() => splitTab(tabId, 'right', tabLabel)}
            >
              <PanelRight aria-hidden="true" />
              <Trans>Move to new pane right</Trans>
            </ContextMenuItem>
            {popOutDocName ? <OpenTabInNewWindowItem docName={popOutDocName} /> : null}
          </ContextMenuGroup>
        </ContextMenuContent>
      </ContextMenu>
      {renameOpen && target && renameName ? (
        <FileTargetRenameDialog
          currentName={renameName}
          open
          onOpenChange={setRenameOpen}
          onSave={(nextName) => emitFileTreeMenuActionRename(target, nextName)}
        />
      ) : null}
    </>
  );
}

function TabPinOrCloseButton({
  accessibleLabel,
  closeTab,
  forceCloseVisible = false,
  isActive,
  isPinned,
  shortcutHint = null,
  tabId,
  unpinTab,
}: {
  accessibleLabel: string;
  closeTab: (tabId: string) => void;
  forceCloseVisible?: boolean;
  isActive: boolean;
  isPinned: boolean;
  shortcutHint?: string | null;
  tabId: string;
  unpinTab: (tabId: string) => void;
}) {
  const { t } = useLingui();
  if (shortcutHint) {
    return <TabShortcutHint value={shortcutHint} />;
  }

  if (isPinned) {
    return (
      <Button
        variant="ghost"
        size="icon-xs"
        type="button"
        aria-label={t`Unpin ${accessibleLabel}`}
        data-testid="editor-tab-unpin-button"
        className="mr-1.5 text-primary! hover:bg-primary/10!"
        onClick={(event) => {
          event.stopPropagation();
          unpinTab(tabId);
        }}
      >
        <PinIcon aria-hidden="true" />
      </Button>
    );
  }

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-xs"
      aria-label={t`Close ${accessibleLabel}`}
      data-testid="editor-tab-close-button"
      className={getTabCloseButtonClass(forceCloseVisible || isActive)}
      tabIndex={getTabCloseButtonTabIndex(isActive)}
      onClick={(event) => {
        event.stopPropagation();
        closeTab(tabId);
      }}
    >
      <XIcon aria-hidden="true" />
    </Button>
  );
}

function shownTabParts(parts: ReturnType<typeof tabParts>): ReturnType<typeof tabParts> {
  return {
    baseName: escapeNameForDisplay(parts.baseName),
    extension: escapeNameForDisplay(parts.extension),
    label: escapeNameForDisplay(parts.label),
    prefix: escapeNameForDisplay(parts.prefix),
  };
}

function TabPathTooltip({ children, path }: { children: ReactElement; path: string }) {
  const { active } = useDndContext();
  if (active) return children;
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent side="bottom" sideOffset={8} className="max-w-xs break-all">
        {path}
      </TooltipContent>
    </Tooltip>
  );
}

function TabConflictBadge({ hasConflict }: { hasConflict: boolean }) {
  if (!hasConflict) return null;
  return (
    <AlertTriangle
      aria-hidden="true"
      data-testid="editor-tab-conflict-badge"
      className="mr-1 size-3.5 shrink-0 text-warning"
    />
  );
}

function DocumentTabButton({
  accessibleLabel,
  activeLabelId,
  activateTab,
  baseName,
  docName,
  extension,
  folderHint,
  hideDocExtension,
  isActive,
  isPreview,
  promoteTab,
  tabId,
}: {
  accessibleLabel: string;
  activeLabelId?: string;
  activateTab: (tabId: string) => void;
  baseName: string;
  docName: string;
  extension: string;
  folderHint: string | undefined;
  hideDocExtension: boolean;
  isActive: boolean;
  isPreview: boolean;
  promoteTab: (tabId: string) => void;
  tabId: string;
}) {
  const { t } = useLingui();
  const docConflict = useDocConflict(docName);
  const hasConflict = docConflict !== null;
  const buttonAccessibleLabel = hasConflict ? t`${accessibleLabel} (conflict)` : accessibleLabel;
  const fadeTitle = isActive && folderHint === undefined;

  return (
    <TabPathTooltip path={buttonAccessibleLabel}>
      <button
        type="button"
        aria-label={buttonAccessibleLabel}
        dir="auto"
        className={tabTitleClassName(isActive, isPreview)}
        onClick={() => {
          activateTab(tabId);
        }}
        onDoubleClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          promoteTab(tabId);
        }}
        tabIndex={-1}
      >
        <TabConflictBadge hasConflict={hasConflict} />
        <span className="contents" id={activeLabelId}>
          <span className={cn('flex min-w-0 items-center', folderHint === undefined && 'flex-1')}>
            <span
              data-editor-tab-title-overflow={fadeTitle ? 'fade' : 'ellipsis'}
              className={cn(
                'min-w-0 flex-1',
                folderHint === undefined ? getTabTitleOverflowClassName(isActive) : 'truncate',
              )}
            >
              {baseName}
            </span>
            {!hideDocExtension && <span className="shrink-0">{extension}</span>}
          </span>
          {folderHint !== undefined && (
            <span
              dir="auto"
              className={cn(
                'min-w-0 flex-1 truncate indent-1.5 font-normal',
                isActive ? 'text-(--sidebar-selected-muted-foreground)' : 'text-muted-foreground',
              )}
            >
              {' '}
              {folderHint === '' ? t`Brain root` : escapeNameForDisplay(folderHint)}
            </span>
          )}
        </span>
      </button>
    </TabPathTooltip>
  );
}

interface EditorTabFrameProps {
  accessibleLabel: string;
  activateTab: (tabId: string) => void;
  ariaKeyShortcuts?: string;
  children: ReactNode;
  closeTab: (tabId: string) => void;
  closeTabs: (tabIds: readonly string[]) => void;
  docExt?: string;
  dropIndicatorSide?: 'before' | 'after';
  folderPath?: string;
  forceCloseVisible: boolean;
  isActive: boolean;
  isFocusedPane: boolean;
  isPinned: boolean;
  isPreview: boolean;
  openTabs: readonly string[];
  paneId: string;
  pinTab: (tabId: string) => void;
  pinnedTabIds: readonly string[];
  promoteTab: (tabId: string) => void;
  renameName?: string;
  shortcutHint: string | null;
  splitTab: (tabId: string, side: 'left' | 'right', label: string) => void;
  skillMenuItems?: ReactNode;
  tabId: string;
  target?: EditorTabFileTarget;
  unpinTab: (tabId: string) => void;
}

function EditorTabFrame({
  accessibleLabel,
  activateTab,
  ariaKeyShortcuts,
  children,
  closeTab,
  closeTabs,
  docExt,
  dropIndicatorSide,
  folderPath,
  forceCloseVisible,
  isActive,
  isFocusedPane,
  isPinned,
  isPreview,
  openTabs,
  paneId,
  pinTab,
  pinnedTabIds,
  promoteTab,
  renameName,
  shortcutHint,
  splitTab,
  skillMenuItems,
  tabId,
  target,
  unpinTab,
}: EditorTabFrameProps) {
  return (
    <EditorTabContextMenu
      tabId={tabId}
      docExt={docExt}
      folderPath={folderPath}
      target={target}
      renameName={renameName}
      openTabs={openTabs}
      closeTab={closeTab}
      closeTabs={closeTabs}
      isPreview={isPreview}
      pinTab={pinTab}
      pinnedTabIds={pinnedTabIds}
      promoteTab={promoteTab}
      splitTab={splitTab}
      skillMenuItems={skillMenuItems}
      tabLabel={accessibleLabel}
      unpinTab={unpinTab}
    >
      <SortableTab
        dropIndicatorSide={dropIndicatorSide}
        label={accessibleLabel}
        paneId={paneId}
        splittable
        tabId={tabId}
        activateFromKeyboard={() => activateTab(tabId)}
        aria-current={isActive ? 'page' : undefined}
        aria-keyshortcuts={ariaKeyShortcuts}
        data-active-tab={isActive ? 'true' : undefined}
        data-preview-tab={isPreview ? 'true' : undefined}
        className={tabShellClassName(isActive, isFocusedPane)}
        onAuxClick={(event) => {
          if (event.button !== 1) return;
          event.preventDefault();
          if (!isPinned) closeTab(tabId);
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) activateTab(tabId);
        }}
      >
        {children}
        <TabPinOrCloseButton
          accessibleLabel={accessibleLabel}
          closeTab={closeTab}
          forceCloseVisible={forceCloseVisible}
          isActive={isActive}
          isPinned={isPinned}
          shortcutHint={shortcutHint}
          tabId={tabId}
          unpinTab={unpinTab}
        />
      </SortableTab>
    </EditorTabContextMenu>
  );
}

interface EditorTabsProps {
  stacked?: boolean;
  tabless?: boolean;
  panePicker?: ReactNode;
  dropIndicatorIndex?: number | null;
  paneId: string;
  onSplitComplete?: (paneId: string, tabId: string) => void;
  leading?: ReactNode;
  actions?: ReactNode;
  trailing?: ReactNode;
}

export function EditorTabs({
  stacked = false,
  tabless = false,
  panePicker,
  dropIndicatorIndex = null,
  paneId,
  onSplitComplete,
  actions,
  leading,
  trailing,
}: EditorTabsProps) {
  const { t } = useLingui();
  const context = useDocumentContext();
  const { reopenClosedTab } = context;
  const pane = context.panes.find((candidate) => candidate.id === paneId) ?? context.panes[0];
  const resolvedPaneId = pane?.id ?? paneId;
  const openTabs = pane?.openTabs ?? [];
  const pinnedTabIds = pane?.pinnedTabIds ?? [];
  const previewTabId = pane?.previewTabId ?? null;
  const newTabIds = pane?.newTabIds ?? [];
  const visibleTabIds = context.visibleTabIdsByPane.get(resolvedPaneId) ?? [
    ...openTabs,
    ...newTabIds,
  ];
  const activeTarget = pane?.activeTarget ?? null;
  const activeContextTabId = pane?.activeTabId ?? null;
  const activeNewTabId = pane?.activeNewTabId ?? null;
  const isNewTabActive = activeNewTabId !== null;
  const isFocusedPane = context.focusedPaneId === resolvedPaneId;
  const studioDocNames = useStudioDocNames();
  const hasSkillTab = visibleTabIds.some((tabId) => {
    const tab = parseEditorTabId(tabId);
    return (
      tab.kind === 'skill-file' ||
      (tab.kind === 'doc' && showsSkillChrome(tab.docName, studioDocNames.has(tab.docName)))
    );
  });
  const skillsState = useSkills({ enabled: hasSkillTab });
  const skillActions = useSkillActions();
  const editableSkills =
    skillsState.status === 'ready' ? skillsState.data.filter((skill) => !skill.managed) : [];
  const editableSkillsByTabId = new Map(
    editableSkills.map((skill) => [skillEntryLiveDocName(skill), skill] as const),
  );
  const skillNamesByScope = new Map(
    (['project', 'global'] as const).map((scope) => [
      scope,
      new Set(
        skillsState.status === 'ready'
          ? skillsState.data.filter((skill) => skill.scope === scope).map((skill) => skill.name)
          : [],
      ),
    ]),
  );
  const activateTab = (tabId: string) => context.activateTabInPane(resolvedPaneId, tabId);
  const activateNewTab = (tabId: string) => context.activateNewTabInPane(resolvedPaneId, tabId);
  const closeTab = (tabId: string) => context.closeTabInPane(resolvedPaneId, tabId);
  const closeTabs = (tabIds: readonly string[]) => context.closeTabsInPane(resolvedPaneId, tabIds);
  const closeNewTab = (tabId: string) => context.closeNewTabInPane(resolvedPaneId, tabId);
  const newTabCreatesFile = useNewTabCreatesFile();
  const offersNewTab = useBrainEditAccess() !== 'view-only';
  const openNewTab = () => {
    if (newTabCreatesFile) emitCreateUntitledFile({ paneId: resolvedPaneId });
    else context.openNewTabInPane(resolvedPaneId);
  };
  const openNewTabFromShortcut = useEffectEvent(() => {
    if (!offersNewTab) return;
    revealEditorBeforeActing();
    openNewTab();
  });
  const pinTab = (tabId: string) => context.pinTabInPane(resolvedPaneId, tabId);
  const unpinTab = (tabId: string) => context.unpinTabInPane(resolvedPaneId, tabId);
  const promoteTab = (tabId: string) => context.promoteTabInPane(resolvedPaneId, tabId);
  const [splitAnnouncement, setSplitAnnouncement] = useState({ id: 0, text: '' });
  function splitTab(tabId: string, side: 'left' | 'right', label: string) {
    const result = context.moveTabToNewPane(tabId, side);
    if (result instanceof Promise) {
      void result.then((paneId) => completeSplit(paneId, tabId, side, label));
    } else completeSplit(result, tabId, side, label);
  }
  function completeSplit(
    nextPaneId: string | null,
    tabId: string,
    side: 'left' | 'right',
    label: string,
  ) {
    if (!nextPaneId) return;
    const text =
      side === 'left'
        ? t`Moved ${label} to a new pane on the left.`
        : t`Moved ${label} to a new pane on the right.`;
    setSplitAnnouncement((current) => ({ id: current.id + 1, text }));
    onSplitComplete?.(nextPaneId, tabId);
  }
  const { pageMeta } = usePageList();
  const folderHints = getDocumentTabFolderHints(context.panes, pageMeta, studioDocNames);
  const [showTabShortcutHints, setShowTabShortcutHints] = useState(false);
  const tabScrollRef = useRef<HTMLDivElement>(null);
  const tabShortcutHintTimerRef = useRef<number | null>(null);
  const isTabShortcutModifierHeldRef = useRef(false);
  const showTabShortcutHintsRef = useRef(false);
  const activeTabId =
    activeContextTabId ?? (activeTarget ? tabIdForNavigationTarget(activeTarget) : null);

  function dropIndicatorSideForTab(tabIndex: number): 'before' | 'after' | undefined {
    if (dropIndicatorIndex === tabIndex) return 'before';
    if (dropIndicatorIndex === visibleTabIds.length && tabIndex === visibleTabIds.length - 1) {
      return 'after';
    }
    return undefined;
  }

  useEffect(() => {
    return () => {
      if (tabShortcutHintTimerRef.current === null) return;
      window.clearTimeout(tabShortcutHintTimerRef.current);
      tabShortcutHintTimerRef.current = null;
    };
  }, []);

  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  const newTabIdSet = new Set(newTabIds);

  function closeVisibleTabs(tabIds: readonly string[]) {
    const documentTabIds: string[] = [];
    const emptyTabIds: string[] = [];

    for (const tabId of tabIds) {
      if (newTabIdSet.has(tabId)) {
        emptyTabIds.push(tabId);
      } else {
        documentTabIds.push(tabId);
      }
    }

    if (documentTabIds.length > 0) closeTabs(documentTabIds);
    for (const tabId of emptyTabIds) closeNewTab(tabId);
  }

  useEffect(() => {
    if (!isFocusedPane) return;
    const currentNewTabIds = new Set(newTabIds);
    const currentVisibleTabIds = [...openTabs, ...newTabIds];

    function clearTabShortcutHintTimer() {
      if (tabShortcutHintTimerRef.current === null) return;
      window.clearTimeout(tabShortcutHintTimerRef.current);
      tabShortcutHintTimerRef.current = null;
    }

    function setTabShortcutModifierHeld(nextValue: boolean) {
      if (isTabShortcutModifierHeldRef.current === nextValue) return;
      isTabShortcutModifierHeldRef.current = nextValue;
    }

    function setTabShortcutHintsVisible(nextValue: boolean) {
      if (showTabShortcutHintsRef.current === nextValue) return;
      showTabShortcutHintsRef.current = nextValue;
      setShowTabShortcutHints(nextValue);
    }

    function scheduleTabShortcutHintReveal() {
      setTabShortcutModifierHeld(true);
      if (showTabShortcutHintsRef.current || tabShortcutHintTimerRef.current !== null) return;
      tabShortcutHintTimerRef.current = window.setTimeout(() => {
        tabShortcutHintTimerRef.current = null;
        if (!isTabShortcutModifierHeldRef.current || sessionTabsHostHasFocus()) return;
        setTabShortcutHintsVisible(true);
      }, TAB_SHORTCUT_HINT_DELAY_MS);
    }

    function clearShortcutHints() {
      clearTabShortcutHintTimer();
      setTabShortcutModifierHeld(false);
      setTabShortcutHintsVisible(false);
    }

    function activateVisibleTab(tabId: string) {
      if (currentNewTabIds.has(tabId)) {
        context.activateNewTabInPane(resolvedPaneId, tabId);
      } else {
        context.activateTabInPane(resolvedPaneId, tabId);
      }
    }

    function activateTabByOffset(offset: number) {
      if (currentVisibleTabIds.length === 0) return;
      const activeVisibleTabId = isNewTabActive ? activeNewTabId : activeTabId;
      const activeIndex = activeVisibleTabId
        ? currentVisibleTabIds.indexOf(activeVisibleTabId)
        : -1;
      const baseIndex = activeIndex >= 0 ? activeIndex : 0;
      const nextIndex =
        (baseIndex + offset + currentVisibleTabIds.length) % currentVisibleTabIds.length;
      activateVisibleTab(currentVisibleTabIds[nextIndex]);
    }

    function onKeyDown(event: globalThis.KeyboardEvent) {
      if (!hasTabShortcutModifier(event)) return;
      if (isOverlayLayerOpen()) return;
      const sessionTabsOwnNumberKeys = sessionTabsHostHasFocus();
      if (!sessionTabsOwnNumberKeys) scheduleTabShortcutHintReveal();

      if (matchesKeyboardShortcut(event, 'tab-new')) {
        event.preventDefault();
        openNewTabFromShortcut();
        return;
      }
      if (matchesKeyboardShortcut(event, 'tab-reopen-closed')) {
        event.preventDefault();
        revealEditorBeforeActing();
        reopenClosedTab();
        return;
      }
      if (matchesKeyboardShortcut(event, 'tab-next')) {
        event.preventDefault();
        revealEditorBeforeActing();
        activateTabByOffset(1);
        return;
      }
      if (matchesKeyboardShortcut(event, 'tab-previous')) {
        event.preventDefault();
        revealEditorBeforeActing();
        activateTabByOffset(-1);
        return;
      }

      if (sessionTabsOwnNumberKeys) return;
      const jumpIndex = jumpTabIndexFromShortcut(event, currentVisibleTabIds.length);
      if (jumpIndex === null) return;
      event.preventDefault();
      revealEditorBeforeActing();
      activateVisibleTab(currentVisibleTabIds[jumpIndex]);
    }

    function onKeyUp(event: globalThis.KeyboardEvent) {
      if (!event.metaKey && !event.ctrlKey) clearShortcutHints();
    }

    function onFocusIn() {
      if (sessionTabsHostHasFocus()) clearShortcutHints();
    }

    window.addEventListener('keydown', onKeyDown, { capture: true });
    window.addEventListener('keyup', onKeyUp, { capture: true });
    window.addEventListener('blur', clearShortcutHints);
    document.addEventListener('visibilitychange', clearShortcutHints);
    document.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      window.removeEventListener('keyup', onKeyUp, { capture: true });
      window.removeEventListener('blur', clearShortcutHints);
      document.removeEventListener('visibilitychange', clearShortcutHints);
      document.removeEventListener('focusin', onFocusIn);
    };
  }, [
    activeNewTabId,
    activeTabId,
    context.activateNewTabInPane,
    context.activateTabInPane,
    isFocusedPane,
    isNewTabActive,
    newTabIds,
    openTabs,
    reopenClosedTab,
    resolvedPaneId,
  ]);
  const forceTabCloseVisible = showTabShortcutHints;
  const selectedTabId = isNewTabActive ? activeNewTabId : activeTabId;
  const previousSelectedTabIdRef = useRef(selectedTabId);
  const shownTabsKey = visibleTabIds.join('\n');

  useLayoutEffect(() => {
    const scrollContainer = tabScrollRef.current;
    if (!scrollContainer) return;
    syncTabOverflowFade(scrollContainer);
  });

  useLayoutEffect(() => {
    const scrollContainer = tabScrollRef.current;
    if (!scrollContainer || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => syncTabOverflowFade(scrollContainer));
    observer.observe(scrollContainer);
    return () => observer.disconnect();
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: a restored or closed tab moves the selected one, so the shown tabs re-run the reveal.
  useEffect(() => {
    const previousSelectedTabId = previousSelectedTabIdRef.current;
    previousSelectedTabIdRef.current = selectedTabId;
    const scrollContainer = tabScrollRef.current;
    if (selectedTabId === null || !scrollContainer) return;
    const tab = findEditorTabElement(scrollContainer, resolvedPaneId, selectedTabId);
    if (!tab) return;
    if (selectedTabId !== previousSelectedTabId) {
      tab.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => scrollTabStripTo(scrollContainer, tab));
    observer.observe(scrollContainer);
    observer.observe(tab);
    return () => {
      observer.disconnect();
      scrollContainer.style.removeProperty('--tabs-reveal-room');
    };
  }, [resolvedPaneId, selectedTabId, shownTabsKey]);

  const twoRows = stacked && !tabless;
  const endControls = (
    <Fragment key="pane-actions">
      {actions}
      {twoRows ? (
        <div className="col-start-3 row-start-1 flex items-center">{trailing}</div>
      ) : (
        trailing
      )}
    </Fragment>
  );
  const newTabLabel = tabless && newTabCreatesFile ? t`New file` : t`New tab`;
  const newTabButton = offersNewTab ? (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            type="button"
            size={tabless ? 'icon-sm' : 'icon-xs'}
            variant="ghost"
            aria-label={newTabLabel}
            data-testid="editor-new-tab-button"
            className={cn(
              'shrink-0',
              tabless ? 'ms-auto text-muted-foreground' : 'pointer-coarse:ms-1.5',
              isElectronHost && '[-webkit-app-region:no-drag]',
            )}
            onClick={openNewTab}
          />
        }
      >
        <PlusIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{newTabLabel}</TooltipContent>
    </Tooltip>
  ) : null;
  return (
    <div
      data-editor-pane-tabs={stacked ? undefined : resolvedPaneId}
      data-stacked-pane-header={stacked ? '' : undefined}
      data-tabless-pane-header={tabless ? '' : undefined}
      data-electron-drag={isElectronHost ? '' : undefined}
      className={cn(
        'w-full min-w-0 touch-manipulation items-center overflow-hidden ps-2',
        twoRows
          ? 'grid h-22 grid-cols-[auto_minmax(0,1fr)_auto] grid-rows-2 gap-x-1 pe-2'
          : 'flex h-11',
        tabless && 'gap-x-1 pe-2',
        isElectronHost && '[-webkit-app-region:drag]',
      )}
    >
      {twoRows ? (
        <div className="col-start-1 row-start-1 flex items-center">{leading}</div>
      ) : (
        leading
      )}
      {tabless && panePicker}
      {tabless && newTabButton}
      {stacked && endControls}
      <div
        data-editor-pane-tabs={stacked ? resolvedPaneId : undefined}
        data-editor-tab-overflow-root=""
        data-electron-drag={isElectronHost ? '' : undefined}
        className={cn(
          'relative min-w-0 flex-1 self-stretch items-center gap-px overflow-hidden',
          tabless ? 'hidden' : 'flex',
          twoRows && 'col-span-full row-start-2',
          isElectronHost && '[-webkit-app-region:drag]',
        )}
      >
        {tabless ? null : panePicker}
        <span
          aria-atomic="true"
          aria-live="polite"
          data-testid="editor-tab-split-announcement"
          className="sr-only"
        >
          <span key={splitAnnouncement.id}>{splitAnnouncement.text}</span>
        </span>
        <SortableContext items={[...visibleTabIds]} strategy={horizontalListSortingStrategy}>
          <div
            className={cn(
              'relative h-full w-fit min-w-0 shrink self-center',
              isElectronHost && '[-webkit-app-region:no-drag]',
            )}
          >
            <div
              ref={tabScrollRef}
              data-editor-tab-scroll=""
              className="[--ok-tab-basis:--spacing(36)] scrollbar-none flex h-full w-fit max-w-full min-w-0 items-center gap-px overflow-x-auto overflow-y-hidden overscroll-x-contain"
              onScroll={(event) => syncTabOverflowFade(event.currentTarget)}
              onWheel={scrollTabStripOnWheel}
            >
              {visibleTabIds.length === 0 && dropIndicatorIndex === 0 ? (
                <span
                  aria-hidden="true"
                  data-editor-tab-drop-indicator="before"
                  className="pointer-events-none absolute inset-y-1 left-0 z-30 w-0.5 rounded-full bg-primary"
                />
              ) : null}
              {visibleTabIds.map((tabId, tabIndex) => {
                const shortcutHint = showTabShortcutHints
                  ? shortcutDigitForIndex(tabIndex, visibleTabIds.length)
                  : null;
                const ariaKeyShortcuts = isFocusedPane
                  ? tabAriaKeyShortcutsForIndex(tabIndex, visibleTabIds.length)
                  : undefined;
                if (newTabIdSet.has(tabId)) {
                  const isActive = tabId === activeNewTabId;
                  return (
                    <EditorTabContextMenu
                      key={context.tabMountKeys?.get(tabId) ?? tabId}
                      tabId={tabId}
                      canPin={false}
                      openTabs={visibleTabIds}
                      closeTab={closeNewTab}
                      closeTabs={closeVisibleTabs}
                      pinTab={pinTab}
                      pinnedTabIds={pinnedTabIds}
                      promoteTab={promoteTab}
                      splitTab={splitTab}
                      tabLabel={t`New tab`}
                      unpinTab={unpinTab}
                    >
                      <SortableTab
                        dropIndicatorSide={dropIndicatorSideForTab(tabIndex)}
                        label={t`New tab`}
                        paneId={resolvedPaneId}
                        splittable
                        tabId={tabId}
                        activateFromKeyboard={() => activateNewTab(tabId)}
                        aria-current={isActive ? 'page' : undefined}
                        aria-keyshortcuts={ariaKeyShortcuts}
                        data-active-tab={isActive ? 'true' : undefined}
                        className={tabShellClassName(isActive, isFocusedPane)}
                        onAuxClick={(event) => {
                          if (event.button !== 1) return;
                          event.preventDefault();
                          closeNewTab(tabId);
                        }}
                        onClick={(event) => {
                          if (event.target !== event.currentTarget) return;
                          activateNewTab(tabId);
                        }}
                      >
                        <button
                          type="button"
                          aria-label={t`Activate new tab`}
                          data-testid="editor-new-tab-placeholder-button"
                          className={tabTitleClassName(isActive, false)}
                          onClick={() => activateNewTab(tabId)}
                          tabIndex={-1}
                        >
                          <span
                            data-editor-tab-title-overflow="ellipsis"
                            className="min-w-0 truncate"
                          >
                            {isBlobRunnerNewTabId(tabId) ? (
                              <Trans>Blob Run</Trans>
                            ) : (
                              <Trans>New tab</Trans>
                            )}
                          </span>
                        </button>
                        {shortcutHint ? (
                          <TabShortcutHint value={shortcutHint} />
                        ) : (
                          <button
                            type="button"
                            aria-label={t`Close new tab`}
                            data-testid="editor-new-tab-placeholder-close"
                            className={getTabCloseButtonClass(forceTabCloseVisible || isActive)}
                            tabIndex={getTabCloseButtonTabIndex(isActive)}
                            onClick={(event) => {
                              event.stopPropagation();
                              closeNewTab(tabId);
                            }}
                          >
                            <XIcon aria-hidden="true" className="size-3.5" />
                          </button>
                        )}
                      </SortableTab>
                    </EditorTabContextMenu>
                  );
                }

                const tab = parseEditorTabId(tabId);
                const isActive = tabId === activeTabId;
                const isPinned = pinnedTabIds.includes(tabId);
                const isPreview = tabId === previewTabId;
                if (tab.kind === 'folder') {
                  const parts = tabParts(tab.folderPath, '/');
                  const { baseName, label, prefix } = shownTabParts(parts);
                  const accessibleLabel = `${prefix}${label}`;
                  return (
                    <EditorTabFrame
                      key={context.tabMountKeys?.get(tabId) ?? tabId}
                      accessibleLabel={accessibleLabel}
                      activateTab={activateTab}
                      ariaKeyShortcuts={ariaKeyShortcuts}
                      dropIndicatorSide={dropIndicatorSideForTab(tabIndex)}
                      tabId={tabId}
                      paneId={resolvedPaneId}
                      target={{
                        kind: 'folder',
                        target: tab.folderPath,
                        folderPath: tab.folderPath,
                      }}
                      renameName={parts.baseName}
                      openTabs={visibleTabIds}
                      closeTab={closeTab}
                      closeTabs={closeVisibleTabs}
                      forceCloseVisible={forceTabCloseVisible}
                      isActive={isActive}
                      isFocusedPane={isFocusedPane}
                      isPinned={isPinned}
                      isPreview={isPreview}
                      pinTab={pinTab}
                      pinnedTabIds={pinnedTabIds}
                      promoteTab={promoteTab}
                      shortcutHint={shortcutHint}
                      splitTab={splitTab}
                      unpinTab={unpinTab}
                    >
                      <TabPathTooltip path={accessibleLabel}>
                        <button
                          type="button"
                          aria-label={accessibleLabel}
                          dir="auto"
                          className={tabTitleClassName(isActive, isPreview)}
                          onClick={() => activateTab(tabId)}
                          onDoubleClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            promoteTab(tabId);
                          }}
                          tabIndex={-1}
                        >
                          <span
                            data-editor-tab-title-overflow={isActive ? 'fade' : 'ellipsis'}
                            className={cn('min-w-0 flex-1', getTabTitleOverflowClassName(isActive))}
                          >
                            {prefix && (
                              <span
                                className={cn(
                                  '@max-[5rem]/tab:hidden',
                                  isActive && 'text-muted-foreground',
                                )}
                              >
                                {prefix}
                              </span>
                            )}
                            <span>{baseName}/</span>
                          </span>
                        </button>
                      </TabPathTooltip>
                    </EditorTabFrame>
                  );
                }

                if (
                  tab.kind === 'asset' ||
                  tab.kind === 'skill-file' ||
                  tab.kind === 'skill-preview'
                ) {
                  let labelPath: string;
                  switch (tab.kind) {
                    case 'asset':
                      labelPath = tab.assetPath;
                      break;
                    case 'skill-file':
                      labelPath = tab.path;
                      break;
                    case 'skill-preview':
                      labelPath = tab.name;
                      break;
                  }
                  const parts = tabParts(labelPath, '');
                  const { baseName, label, prefix } = shownTabParts(parts);
                  const accessibleLabel = `${prefix}${label}`;
                  const skillFileCandidates =
                    tab.kind === 'skill-file'
                      ? editableSkills.filter(
                          (skill) => skill.scope === tab.scope && skill.name === tab.name,
                        )
                      : [];
                  const skillFileOwner =
                    tab.kind === 'skill-file'
                      ? tab.host
                        ? skillFileCandidates.find((skill) => skill.hosts[0] === tab.host)
                        : skillFileCandidates.length === 1
                          ? skillFileCandidates[0]
                          : undefined
                      : undefined;
                  return (
                    <EditorTabFrame
                      key={context.tabMountKeys?.get(tabId) ?? tabId}
                      accessibleLabel={accessibleLabel}
                      activateTab={activateTab}
                      ariaKeyShortcuts={ariaKeyShortcuts}
                      dropIndicatorSide={dropIndicatorSideForTab(tabIndex)}
                      tabId={tabId}
                      paneId={resolvedPaneId}
                      target={
                        tab.kind === 'asset'
                          ? {
                              kind: 'asset',
                              target: tab.assetPath,
                              assetPath: tab.assetPath,
                              mediaKind: null,
                            }
                          : undefined
                      }
                      renameName={tab.kind === 'asset' ? parts.baseName : undefined}
                      folderPath={
                        tab.kind === 'skill-file' && prefix !== '' ? prefix.slice(0, -1) : undefined
                      }
                      openTabs={visibleTabIds}
                      closeTab={closeTab}
                      closeTabs={closeVisibleTabs}
                      forceCloseVisible={forceTabCloseVisible}
                      isActive={isActive}
                      isFocusedPane={isFocusedPane}
                      isPinned={isPinned}
                      isPreview={isPreview}
                      pinTab={pinTab}
                      pinnedTabIds={pinnedTabIds}
                      promoteTab={promoteTab}
                      shortcutHint={shortcutHint}
                      splitTab={splitTab}
                      skillMenuItems={
                        tab.kind === 'skill-file' && skillFileOwner ? (
                          <SkillFileContextMenuItems
                            actions={skillActions}
                            filePath={tab.path}
                            menuKind="context"
                            skill={skillFileOwner}
                          />
                        ) : undefined
                      }
                      unpinTab={unpinTab}
                    >
                      <TabPathTooltip path={accessibleLabel}>
                        <button
                          type="button"
                          id={isActive ? `editor-active-tab-${resolvedPaneId}` : undefined}
                          aria-label={accessibleLabel}
                          dir="auto"
                          className={tabTitleClassName(isActive, isPreview)}
                          onClick={() => activateTab(tabId)}
                          onDoubleClick={(event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            promoteTab(tabId);
                          }}
                          tabIndex={-1}
                        >
                          <span
                            data-editor-tab-title-overflow={isActive ? 'fade' : 'ellipsis'}
                            className={cn('min-w-0 flex-1', getTabTitleOverflowClassName(isActive))}
                          >
                            {prefix ? (
                              <span
                                className={cn(
                                  'text-muted-foreground/60 @max-[5rem]/tab:hidden',
                                  isActive && 'text-muted-foreground',
                                )}
                              >
                                {prefix}
                              </span>
                            ) : null}
                            <span>{baseName}</span>
                          </span>
                        </button>
                      </TabPathTooltip>
                    </EditorTabFrame>
                  );
                }

                const docName = tab.docName;
                const studio = studioDocNames.has(docName);
                const hasFileTargetActions = !showsSkillChrome(docName, studio);
                const skill = hasFileTargetActions ? undefined : editableSkillsByTabId.get(docName);
                const docExt = documentTabExtension(docName, pageMeta.get(docName)?.docExt);
                const bundleFile =
                  skill || hasFileTargetActions
                    ? null
                    : skillFileForDocName(docName, editableSkills, docExt);
                const fileParts = tabParts(docName, docExt);
                const parts = (studio ? brainSkillTabParts(docName) : null) ?? fileParts;
                const { baseName, extension, label, prefix } = shownTabParts(parts);
                const accessibleLabel = `${prefix}${label}`;
                const hideDocExtension = hidesDocumentTabExtension(docExt);
                const externalFile = parseExternalSkillDocName(docName)?.rel;
                const folderPath = externalFile
                  ? tabParts(externalFile, '').prefix.slice(0, -1) || undefined
                  : isManagedArtifactDocName(docName)
                    ? undefined
                    : fileParts.prefix.slice(0, -1);
                return (
                  <EditorTabFrame
                    key={context.tabMountKeys?.get(tabId) ?? tabId}
                    accessibleLabel={accessibleLabel}
                    activateTab={activateTab}
                    ariaKeyShortcuts={ariaKeyShortcuts}
                    dropIndicatorSide={dropIndicatorSideForTab(tabIndex)}
                    tabId={tabId}
                    paneId={resolvedPaneId}
                    docExt={docExt}
                    folderPath={
                      folderPath === undefined ? undefined : escapeNameForDisplay(folderPath)
                    }
                    target={
                      hasFileTargetActions ? { kind: 'doc', target: docName, docName } : undefined
                    }
                    renameName={
                      hasFileTargetActions ? `${parts.baseName}${parts.extension}` : undefined
                    }
                    openTabs={visibleTabIds}
                    closeTab={closeTab}
                    closeTabs={closeVisibleTabs}
                    forceCloseVisible={forceTabCloseVisible}
                    isActive={isActive}
                    isFocusedPane={isFocusedPane}
                    isPinned={isPinned}
                    isPreview={isPreview}
                    pinTab={pinTab}
                    pinnedTabIds={pinnedTabIds}
                    promoteTab={promoteTab}
                    shortcutHint={shortcutHint}
                    splitTab={splitTab}
                    skillMenuItems={
                      skill ? (
                        <SkillContextMenuItems
                          actions={skillActions}
                          existingNames={skillNamesByScope.get(skill.scope) ?? EMPTY_SKILL_NAME_SET}
                          menuKind="context"
                          skill={skill}
                        />
                      ) : bundleFile ? (
                        <SkillFileContextMenuItems
                          actions={skillActions}
                          filePath={bundleFile.filePath}
                          menuKind="context"
                          skill={bundleFile.skill}
                        />
                      ) : undefined
                    }
                    unpinTab={unpinTab}
                  >
                    <DocumentTabButton
                      activeLabelId={isActive ? `editor-active-tab-${resolvedPaneId}` : undefined}
                      accessibleLabel={accessibleLabel}
                      activateTab={activateTab}
                      baseName={baseName}
                      docName={docName}
                      extension={extension}
                      folderHint={folderHints.get(docName)}
                      hideDocExtension={hideDocExtension}
                      isActive={isActive}
                      isPreview={isPreview}
                      promoteTab={promoteTab}
                      tabId={tabId}
                    />
                  </EditorTabFrame>
                );
              })}
            </div>
          </div>
        </SortableContext>
        {tabless ? null : newTabButton}
      </div>
      {!stacked && endControls}
      {skillActions.dialogs}
    </div>
  );
}
