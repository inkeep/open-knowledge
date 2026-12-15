// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { DndContext, type DragEndEvent, PointerSensor, useSensor, useSensors } from '@dnd-kit/core';
import {
  arrayMove,
  horizontalListSortingStrategy,
  SortableContext,
  useSortable,
} from '@dnd-kit/sortable';
import { Trans, useLingui } from '@lingui/react/macro';
import { Columns2Icon, PanelBottomIcon, PanelRightIcon, XIcon } from 'lucide-react';
import {
  type ReactElement,
  type ReactNode,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/base-button';
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/base-context-menu';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/base-tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { InputGroup, InputGroupInput } from '@/components/ui/input-group';
import { PANE_CARD_TOP_BAR_CLASS } from '@/components/ui/pane-card';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { cn } from '@/lib/utils';
import type { SplitOffer } from './agents-split-layout';
import {
  createTabReorderModifier,
  getSortableTabStyle,
  measureTabReorderBounds,
  shouldOpenTabContextMenu,
  TAB_CLOSE_BUTTON_CLASS,
  TAB_HOVER_SURFACE_IMPORTANT_CLASS,
  TAB_REORDER_AUTO_SCROLL,
  TAB_SELECTED_SURFACE_IMPORTANT_CLASS,
  TAB_TITLE_FADE_CLASS,
  type TabReorderBounds,
  tabRunCollisionDetection,
} from './editor-tabs-chrome';
import { scrollTabStripOnWheel } from './tab-strip-wheel';
import { CLOSED_TAB_TOOLTIP, nextOpenTabTooltip, type OpenTabTooltip } from './tab-tooltip-state';

const TERMINAL_TAB_SORTABLE_SELECTOR = '[data-terminal-tab-sortable]';

const NUMBERED_TAB_COUNT = 9;

function sessionTabKeyShortcuts(index: number): string | undefined {
  if (index >= NUMBERED_TAB_COUNT) return undefined;
  return `${primaryModifierKey()}+${index + 1}`;
}

function SortableTerminalTab({
  id,
  disabled,
  children,
}: {
  id: string;
  disabled: boolean;
  children: (sortable: {
    setNodeRef: (node: HTMLElement | null) => void;
    listeners: ReturnType<typeof useSortable>['listeners'];
    style: ReturnType<typeof getSortableTabStyle>;
  }) => ReactNode;
}) {
  const { setNodeRef, listeners, rect, transform, transition, isDragging } = useSortable({
    id,
    disabled,
  });
  const style = getSortableTabStyle({
    activeWidth: rect.current?.width,
    isDragging,
    transform,
    transition,
  });
  return children({ setNodeRef, listeners, style });
}

export interface TerminalTabDescriptor {
  readonly id: string;
  readonly label: string;
  readonly icon?: ReactNode;
  readonly tooltip?: ReactNode;
  readonly tooltipDescription?: (openedAt: number) => string;
  readonly srStatus?: ReactNode;
}

export type SessionPanelEdge = 'bottom' | 'right';

export function sessionTabElementId(sessionId: string): string {
  return `session-tab-${sessionId}`;
}

export function sessionPanelElementId(sessionId: string): string {
  return `session-panel-${sessionId}`;
}

const TAB_SPLIT_VISIBLE_SURFACE_CLASS = `${TAB_HOVER_SURFACE_IMPORTANT_CLASS} ring-1 ring-border ring-inset`;

function StripSplitMenuItems({
  rowItems,
  openInSplit,
  closeSplit,
}: {
  readonly rowItems: ReactNode;
  readonly openInSplit: { readonly open: () => void; readonly withdrawn: boolean } | undefined;
  readonly closeSplit: (() => void) | undefined;
}) {
  return (
    <>
      {openInSplit !== undefined ? (
        <ContextMenuItem onClick={openInSplit.open} disabled={openInSplit.withdrawn}>
          <Columns2Icon aria-hidden="true" />
          <Trans>Open in split view</Trans>
        </ContextMenuItem>
      ) : null}
      {closeSplit !== undefined ? (
        <ContextMenuItem onClick={closeSplit}>
          <XIcon aria-hidden="true" />
          <Trans>Close split view</Trans>
        </ContextMenuItem>
      ) : null}
      {rowItems != null && (openInSplit !== undefined || closeSplit !== undefined) ? (
        <ContextMenuSeparator />
      ) : null}
      {rowItems}
    </>
  );
}

function tabIdAt(target: EventTarget | null): string | null {
  if (!(target instanceof Element)) return null;
  return target.closest('[data-tab-id]')?.getAttribute('data-tab-id') ?? null;
}
type SessionKind = 'terminal' | 'agent';

function StripRowMenu({
  children,
  items,
  disabled,
  focusFallback,
  skipReturnFocusRef,
  onOpen,
}: {
  readonly children: ReactElement;
  readonly items: ReactNode;
  readonly disabled: boolean;
  readonly focusFallback?: RefObject<HTMLElement | null>;
  readonly skipReturnFocusRef?: RefObject<boolean>;
  readonly onOpen?: () => void;
}) {
  const keyboardTriggerRef = useRef<HTMLElement | null>(null);
  if (items == null) return children;

  return (
    <ContextMenu
      disabled={disabled}
      onOpenChange={(open) => {
        if (open) onOpen?.();
      }}
    >
      <ContextMenuTrigger
        render={children}
        onKeyDown={(event) => {
          if (disabled || !shouldOpenTabContextMenu(event)) return;
          event.preventDefault();
          keyboardTriggerRef.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const rect = event.currentTarget.getBoundingClientRect();
          const origin = event.target instanceof Element ? event.target : event.currentTarget;
          origin.dispatchEvent(
            new MouseEvent('contextmenu', {
              bubbles: true,
              cancelable: true,
              clientX: rect.left,
              clientY: rect.bottom,
            }),
          );
        }}
      />
      <ContextMenuContent
        finalFocus={() => {
          if (skipReturnFocusRef?.current === true) {
            skipReturnFocusRef.current = false;
            keyboardTriggerRef.current = null;
            return false;
          }
          const trigger = keyboardTriggerRef.current;
          if (trigger == null) return true;
          keyboardTriggerRef.current = null;
          return (trigger.isConnected ? trigger : focusFallback?.current) ?? false;
        }}
      >
        <ContextMenuGroup>{items}</ContextMenuGroup>
      </ContextMenuContent>
    </ContextMenu>
  );
}

interface TerminalTabStripProps {
  readonly sessions: readonly TerminalTabDescriptor[];
  readonly sessionKind: SessionKind;
  readonly activeSessionId: string;
  readonly onSelect: (id: string) => void;
  readonly onTabActivate?: (id: string) => void;
  readonly newButton?: ReactNode;
  readonly leadingControls?: ReactNode;
  readonly trailingControls?: ReactNode;
  readonly rowMenu?: ReactNode;
  readonly rowMenuFocusFallback?: RefObject<HTMLElement | null>;
  readonly onClose: (id: string) => void;
  readonly onRename?: (id: string, label: string) => void;
  readonly onReorder?: (newOrderIds: readonly string[]) => void;
  readonly onDragActiveChange?: (active: boolean) => void;
  readonly edge?: SessionPanelEdge;
  readonly onPlacementChange?: (placement: SessionPanelEdge) => void;
  readonly children?: ReactNode;
  readonly className?: string;
  readonly draggable?: boolean;
  readonly splitPartnerId?: string | null;
  readonly splitOffers?: {
    readonly offerFor: (id: string) => SplitOffer | null;
    readonly open: (offer: SplitOffer) => boolean;
  };
  readonly onCloseSplit?: () => void;
}

export function TerminalTabStrip({
  sessions,
  sessionKind,
  activeSessionId,
  onSelect,
  onTabActivate,
  newButton,
  leadingControls,
  trailingControls,
  rowMenu,
  rowMenuFocusFallback,
  onClose,
  onRename,
  onReorder,
  onDragActiveChange,
  edge,
  onPlacementChange,
  children,
  className,
  draggable,
  splitPartnerId = null,
  splitOffers,
  onCloseSplit,
}: TerminalTabStripProps) {
  const { t } = useLingui();
  const menuTabRef = useRef<string | null>(null);
  const [menuOffer, setMenuOffer] = useState<{
    readonly offer: SplitOffer;
    readonly withdrawn: boolean;
  } | null>(null);
  const skipMenuReturnFocusRef = useRef(false);
  const tabOpen = (id: string) => sessions.some((session) => session.id === id);
  if (
    menuOffer !== null &&
    !menuOffer.withdrawn &&
    !(tabOpen(menuOffer.offer.pair.first) && tabOpen(menuOffer.offer.pair.second))
  ) {
    setMenuOffer({ offer: menuOffer.offer, withdrawn: true });
  }
  const captureMenuTarget = (target: EventTarget | null) => {
    menuTabRef.current = tabIdAt(target);
  };
  const offerSplitForMenuTab = () => {
    const tabId = menuTabRef.current;
    const offer = tabId === null ? null : (splitOffers?.offerFor(tabId) ?? null);
    setMenuOffer(offer === null ? null : { offer, withdrawn: false });
  };
  const rightEdge = edge === 'right';
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  const windowDragRegion = draggable || isElectronHost;
  const placementTarget: SessionPanelEdge = rightEdge ? 'bottom' : 'right';
  const placementLabel = rightEdge ? t`Move Terminal to bottom` : t`Move Terminal to right`;
  const onMoveRight =
    sessionKind === 'terminal' && edge === 'bottom' && onPlacementChange != null
      ? () => onPlacementChange('right')
      : undefined;
  const rowItems =
    onMoveRight != null ? (
      <ContextMenuItem onClick={onMoveRight}>
        <PanelRightIcon aria-hidden="true" />
        <Trans>Move to right panel</Trans>
      </ContextMenuItem>
    ) : (
      rowMenu
    );

  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [openTooltip, setOpenTooltip] = useState<OpenTabTooltip>(CLOSED_TAB_TOOLTIP);
  const renameInputRef = useRef<HTMLInputElement>(null);
  const cancelRenameRef = useRef(false);
  const renameEnabled = onRename != null;

  useEffect(() => {
    if (renamingId == null) return;
    renameInputRef.current?.focus();
    renameInputRef.current?.select();
  }, [renamingId]);

  useEffect(() => {
    if (renamingId != null && !sessions.some((session) => session.id === renamingId)) {
      cancelRenameRef.current = false;
      setRenamingId(null);
      setRenameValue('');
    }
  }, [sessions, renamingId]);

  function enterRename(session: TerminalTabDescriptor) {
    if (!renameEnabled) return;
    cancelRenameRef.current = false;
    setRenamingId(session.id);
    setRenameValue(session.label);
  }

  function focusTrigger(id: string) {
    const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
    queueMicrotask(() => {
      document.querySelector<HTMLElement>(`[role="tab"][data-tab-id="${safeId}"]`)?.focus();
    });
  }

  function endRename(id: string) {
    if (!cancelRenameRef.current) onRename?.(id, renameValue.trim());
    cancelRenameRef.current = false;
    setRenamingId(null);
    setRenameValue('');
    focusTrigger(id);
  }

  const rowRef = useRef<HTMLDivElement>(null);
  const tabListRef = useRef<HTMLDivElement>(null);
  const [tabReorderBounds, setTabReorderBounds] = useState<TabReorderBounds | null>(null);
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 8 } }));
  const reorderEnabled = onReorder != null;
  const reorderModifiers = [createTabReorderModifier(tabReorderBounds)];
  const activeTabScrollKey =
    activeSessionId === ''
      ? null
      : `${activeSessionId}\u0000${sessions.map((session) => session.id).join('\u0000')}`;

  useEffect(() => {
    if (activeTabScrollKey === null) return;
    const [activeId] = activeTabScrollKey.split('\u0000', 1);
    const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(activeId) : activeId;
    tabListRef.current
      ?.querySelector<HTMLElement>(`[data-tab-id="${safeId}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTabScrollKey]);

  function handleDragStart() {
    setTabReorderBounds(measureTabReorderBounds(rowRef.current, TERMINAL_TAB_SORTABLE_SELECTOR));
    onDragActiveChange?.(true);
  }
  function handleDragEnd(event: DragEndEvent) {
    setTabReorderBounds(null);
    onDragActiveChange?.(false);
    const activeId = String(event.active.id);
    const overId = event.over ? String(event.over.id) : null;
    if (!overId || activeId === overId) return;
    const ids = sessions.map((session) => session.id);
    const from = ids.indexOf(activeId);
    const to = ids.indexOf(overId);
    if (from < 0 || to < 0 || from === to) return;
    onReorder?.(arrayMove(ids, from, to));
  }
  function handleDragCancel() {
    setTabReorderBounds(null);
    onDragActiveChange?.(false);
  }
  return (
    <Tabs
      value={activeSessionId}
      onValueChange={(value: string) => onSelect(value)}
      className={cn('flex min-h-0 min-w-0 flex-1 flex-col gap-2', className)}
    >
      <StripRowMenu
        onOpen={offerSplitForMenuTab}
        items={
          menuOffer !== null || onCloseSplit !== undefined ? (
            <StripSplitMenuItems
              rowItems={rowItems}
              openInSplit={
                menuOffer === null
                  ? undefined
                  : {
                      open: () => {
                        skipMenuReturnFocusRef.current =
                          splitOffers?.open(menuOffer.offer) === true;
                      },
                      withdrawn: menuOffer.withdrawn,
                    }
              }
              closeSplit={
                onCloseSplit === undefined
                  ? undefined
                  : () => {
                      skipMenuReturnFocusRef.current = true;
                      onCloseSplit();
                    }
              }
            />
          ) : (
            rowItems
          )
        }
        skipReturnFocusRef={skipMenuReturnFocusRef}
        disabled={renamingId != null}
        focusFallback={rowMenuFocusFallback}
      >
        <div
          ref={rowRef}
          onContextMenuCapture={(event) => captureMenuTarget(event.target)}
          onPointerDownCapture={(event) => {
            if (event.pointerType === 'touch') captureMenuTarget(event.target);
          }}
          data-terminal-tab-row=""
          data-dock-handle={draggable ? undefined : ''}
          data-electron-drag={windowDragRegion ? '' : undefined}
          className={cn(
            'flex shrink-0 flex-row items-center gap-1 px-1.5 py-1',
            !draggable && PANE_CARD_TOP_BAR_CLASS,
            windowDragRegion && '[-webkit-app-region:drag]',
            draggable &&
              'h-[62px] pr-[22px] pl-[calc(var(--ok-titlebar-reserve-left,1rem)+0.75rem)]',
          )}
        >
          {leadingControls != null ? (
            <div className={cn('shrink-0', windowDragRegion && '[-webkit-app-region:no-drag]')}>
              {leadingControls}
            </div>
          ) : null}
          <DndContext
            sensors={sensors}
            autoScroll={TAB_REORDER_AUTO_SCROLL}
            collisionDetection={tabRunCollisionDetection}
            modifiers={reorderModifiers}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
            accessibility={{
              container: typeof document !== 'undefined' ? document.body : undefined,
            }}
          >
            <SortableContext
              items={sessions.map((session) => session.id)}
              strategy={horizontalListSortingStrategy}
            >
              <div
                onWheel={scrollTabStripOnWheel}
                className={cn(
                  'grid h-auto w-fit max-w-full min-w-0 grid-flow-col items-center justify-start gap-0.5 overflow-x-auto overflow-y-hidden [grid-auto-columns:minmax(8rem,9rem)] [scrollbar-width:none] scroll-fade-mask-x',
                  windowDragRegion && '[-webkit-app-region:no-drag]',
                )}
              >
                <TabsList
                  ref={tabListRef}
                  variant="line"
                  activateOnFocus
                  aria-label={sessionKind === 'agent' ? t`Agent chats` : t`Terminal sessions`}
                  className="contents"
                >
                  {sessions.map((session, index) => {
                    const isActive = session.id === activeSessionId;
                    const isHovered = hoveredId === session.id;
                    const isRenaming = renamingId === session.id;
                    return (
                      <SortableTerminalTab
                        key={session.id}
                        id={session.id}
                        disabled={!reorderEnabled || renamingId != null}
                      >
                        {({ setNodeRef, listeners, style }) => (
                          <Tooltip
                            open={openTooltip.id === session.id}
                            onOpenChange={(open) => {
                              const at = Date.now();
                              setOpenTooltip((current) =>
                                nextOpenTabTooltip(current, session.id, open, at),
                              );
                            }}
                          >
                            <TooltipTrigger
                              render={
                                <TabsTrigger
                                  variant="plain"
                                  ref={setNodeRef}
                                  value={session.id}
                                  data-terminal-tab-sortable=""
                                  {...(sessionKind === 'agent'
                                    ? {
                                        id: sessionTabElementId(session.id),
                                        'aria-controls': sessionPanelElementId(session.id),
                                      }
                                    : {})}
                                  data-tab-id={session.id}
                                  data-split-visible={
                                    session.id === splitPartnerId ? '' : undefined
                                  }
                                  aria-keyshortcuts={sessionTabKeyShortcuts(index)}
                                  style={{ ...style, gridColumn: index + 1, gridRow: 1 }}
                                  {...listeners}
                                  onMouseEnter={() => setHoveredId(session.id)}
                                  onMouseLeave={() => setHoveredId(null)}
                                  onClick={(event) => {
                                    if (event.detail >= 2) return;
                                    onTabActivate?.(session.id);
                                  }}
                                  onDoubleClick={() => enterRename(session)}
                                  onKeyDown={(event) => {
                                    if (event.key === 'F2') {
                                      event.preventDefault();
                                      enterRename(session);
                                    }
                                  }}
                                  className={cn(
                                    'h-7 flex-none justify-start gap-1.5 rounded-md py-0 pr-7 pl-2 text-left text-1sm transition-colors motion-reduce:transition-none',
                                    isActive
                                      ? TAB_SELECTED_SURFACE_IMPORTANT_CLASS
                                      : session.id === splitPartnerId
                                        ? TAB_SPLIT_VISIBLE_SURFACE_CLASS
                                        : isHovered && TAB_HOVER_SURFACE_IMPORTANT_CLASS,
                                    isRenaming && 'w-full opacity-0',
                                    windowDragRegion && '[-webkit-app-region:no-drag]',
                                  )}
                                />
                              }
                            >
                              {session.icon}
                              <span
                                className={cn(
                                  'min-w-0 flex-1',
                                  isActive || isHovered ? TAB_TITLE_FADE_CLASS : 'truncate',
                                )}
                                data-tab-title=""
                              >
                                {session.label}
                              </span>
                              {session.srStatus !== undefined ? (
                                <span className="sr-only">{session.srStatus}</span>
                              ) : null}
                              {session.id === splitPartnerId ? (
                                <span className="sr-only">{t`Shown in split view`}</span>
                              ) : null}
                            </TooltipTrigger>
                            <TooltipContent
                              side="bottom"
                              sideOffset={8}
                              aria-label={session.tooltipDescription?.(openTooltip.openedAt)}
                            >
                              {session.tooltip ?? session.label}
                            </TooltipContent>
                          </Tooltip>
                        )}
                      </SortableTerminalTab>
                    );
                  })}
                </TabsList>
                <div className="contents">
                  {sessions.map((session, index) => {
                    const isActive = session.id === activeSessionId;
                    if (renamingId === session.id) {
                      return (
                        <InputGroup
                          key={session.id}
                          style={{ gridColumn: index + 1, gridRow: 1 }}
                          className={cn(
                            'z-20 h-7 w-full rounded-md border-0 bg-transparent dark:bg-transparent',
                            windowDragRegion && '[-webkit-app-region:no-drag]',
                          )}
                        >
                          <InputGroupInput
                            ref={renameInputRef}
                            value={renameValue}
                            aria-label={t`Rename ${session.label}`}
                            data-testid="terminal-tab-rename-input"
                            className="h-7 px-2 text-1sm"
                            onChange={(event) => setRenameValue(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === 'Enter') {
                                event.preventDefault();
                                renameInputRef.current?.blur();
                              } else if (event.key === 'Escape') {
                                event.preventDefault();
                                cancelRenameRef.current = true;
                                renameInputRef.current?.blur();
                              }
                            }}
                            onBlur={() => endRename(session.id)}
                          />
                        </InputGroup>
                      );
                    }
                    return (
                      <Button
                        key={session.id}
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        aria-label={t`Close ${session.label}`}
                        tabIndex={isActive ? 0 : -1}
                        style={{ gridColumn: index + 1, gridRow: 1 }}
                        className={cn(
                          TAB_CLOSE_BUTTON_CLASS,
                          'z-20 mr-0.5 justify-self-end opacity-0 transition-opacity focus-visible:opacity-100',
                          (isActive || hoveredId === session.id) && 'opacity-100',
                          tabReorderBounds != null && 'pointer-events-none opacity-0',
                          windowDragRegion && '[-webkit-app-region:no-drag]',
                        )}
                        onMouseEnter={() => setHoveredId(session.id)}
                        onMouseLeave={() => setHoveredId(null)}
                        onClick={(event) => {
                          event.stopPropagation();
                          onClose(session.id);
                        }}
                      >
                        <XIcon aria-hidden="true" />
                      </Button>
                    );
                  })}
                </div>
              </div>
            </SortableContext>
          </DndContext>
          {newButton != null ? (
            <div className={cn('shrink-0', windowDragRegion && '[-webkit-app-region:no-drag]')}>
              {newButton}
            </div>
          ) : null}
          <div className="flex-1" />
          {trailingControls != null ? (
            <div className={cn('shrink-0', windowDragRegion && '[-webkit-app-region:no-drag]')}>
              {trailingControls}
            </div>
          ) : null}
          {sessionKind === 'terminal' && edge != null && onPlacementChange != null ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    aria-label={placementLabel}
                    className={cn(
                      'shrink-0 cursor-pointer text-muted-foreground hover:text-foreground',
                      windowDragRegion && '[-webkit-app-region:no-drag]',
                    )}
                    onClick={() => onPlacementChange(placementTarget)}
                  />
                }
              >
                {rightEdge ? (
                  <PanelBottomIcon aria-hidden="true" />
                ) : (
                  <PanelRightIcon aria-hidden="true" />
                )}
              </TooltipTrigger>
              <TooltipContent side="bottom" sideOffset={8}>
                {placementLabel}
              </TooltipContent>
            </Tooltip>
          ) : null}
        </div>
      </StripRowMenu>
      {children}
    </Tabs>
  );
}
