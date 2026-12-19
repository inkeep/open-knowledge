import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  buildTerminalInputBytes,
  TERMINAL_CLIS,
  type TerminalCli,
} from '@inkeep/openknowledge-core/handoff';
import type { TerminalPlacement } from '@inkeep/openknowledge-core/terminal-layout';
import { useLingui } from '@lingui/react/macro';
import { SquareTerminalIcon } from 'lucide-react';
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  Suspense,
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal } from 'react-dom';
import { type ThreadAgentChoice, ThreadAgentChoiceContext } from '@/components/acp/AgentChoiceSub';
import { ChatHistorySideMenuItem } from '@/components/acp/ChatHistorySideMenuItem';
import { ChatWidthMenu } from '@/components/acp/ChatWidthMenu';
import { ChatThreadView, preloadThreadView } from '@/components/acp/lazy-thread-view';
import {
  ThreadHistoryPanel,
  ThreadHistorySearchProvider,
  ThreadHistoryToggle,
} from '@/components/acp/ThreadHistoryPanel';
import {
  ThreadTabIcon,
  ThreadTabPeek,
  ThreadTabScreenReaderStatus,
} from '@/components/acp/ThreadTabStatus';
import { publishReusableSession } from '@/components/reusable-session-store';
import { useAgentSettingsOpener } from '@/components/settings/use-cloud-settings-surface';
import { Button } from '@/components/ui/base-button';
import { TabsContent } from '@/components/ui/base-tabs';
import { Spinner } from '@/components/ui/spinner';
import {
  HISTORY_PANEL_WIDTH_PX,
  useHistoryPresentationMode,
} from '@/hooks/use-history-presentation-mode';
import { agentDisplayName } from '@/lib/acp/agent-display';
import { isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import { detectedHarnessAgents, useAgentCatalogQuery } from '@/lib/acp/catalog';
import {
  type ChatLaunches,
  chatAgentKey,
  effectiveChatAgent,
  launchChat,
  prepareChatLaunchOutsideComposer,
} from '@/lib/acp/chat-launch';
import { clickStamp } from '@/lib/acp/chat-open-timing';
import { useEnabledOverrides } from '@/lib/acp/enabled-agents';
import {
  type AgentThreadLaunchRequest,
  hasInflightThreadLaunch,
  type ThreadLaunchOutcome,
} from '@/lib/acp/launch-agent-thread';
import {
  enabledTerminalClis,
  enabledThreadAgents,
  LAUNCHER_KIND_PANE,
  type LauncherSelection,
  resolveLauncherSelection,
} from '@/lib/acp/launcher-selection';
import {
  type RegisteredAgent,
  registerAgent,
  useDefaultRegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import {
  getAgentThreadClient,
  useAgentChatHost,
  useAgentThreadConnection,
  useAgentThreadListStatus,
  useAgentThreadScope,
  useAgentThreads,
  useInitialRosterThreadIds,
  useOpenAgentThreadTabs,
} from '@/lib/acp/thread-client';
import {
  isEmptyThreadDraft,
  readThreadDraft,
  requestThreadDraftSend,
  stageThreadDraft,
  stageThreadDraftContent,
  type ThreadDraftContent,
} from '@/lib/acp/thread-draft-staging';
import { dropFirstMessage } from '@/lib/acp/unsent-first-message';
import { usePreferredSessionSelection } from '@/lib/acp/use-preferred-session-selection';
import { isCloudHost, isDesktopPage } from '@/lib/brain-capabilities';
import type {
  OkAgentsSplit,
  OkDesktopBridge,
  OkPtyListEntry,
  OkTerminalRestartLaunch,
  OkTerminalRestartSnapshot,
} from '@/lib/desktop-bridge-types';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import {
  type AgentsDockSessionOrder,
  type DockSurface,
  readDockRestoreState,
  readWebDockSessionOrder,
  writeAgentsPanelLevel,
  writeDockSessionOrder,
} from '@/lib/dock-session-persistence';
import {
  isEditableShortcutTarget,
  matchesKeyboardShortcut,
  matchesPrimaryModifier,
  type ShortcutPlatform,
} from '@/lib/keyboard-shortcuts';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import type { NewSessionChoice } from '@/lib/new-session-choice';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import { markSessionTabsHost } from '@/lib/session-tabs-host';
import { useChatHistorySide } from '@/lib/sidebar-side-store';
import { usePreferBareTerminal, writePreferBareTerminal } from '@/lib/terminal-new-tab-store';
import { timeAgo } from '@/lib/time-display';
import { hasActiveNotices } from '@/lib/toast';
import {
  parseStickyCliId,
  saveStickyAgent,
  terminalCliId,
  threadAgentId,
  useStickyAgent,
} from '@/lib/unified-agent-store';
import { cn } from '@/lib/utils';
import { setViewMenuState } from '@/lib/view-menu-state-store';
import { createLiveRegionQueue, type LiveRegionQueue } from './acp/live-region-queue';

const TERMINAL_HOST_MENU_ACTIONS = [
  'new-terminal',
  'kill-terminal',
  'close-active-tab-or-window',
] as const;

import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { AgentSplitPaneHeader } from './AgentSplitPaneHeader';
import {
  agentsSplitLayout,
  offeredSplit,
  otherInSplitPair,
  replaceInSplitPair,
  type SplitOffer,
  type SplitPair,
  splitPairHas,
  splitPairSurvivor,
  useElementBox,
} from './agents-split-layout';
import { subscribeToPreferredSessionRequests } from './handoff/preferred-session-events';
import type {
  SelectedTerminalShortcut,
  SelectedTerminalShortcutHandoff,
} from './handoff/selected-terminal-shortcut';
import { notifySignInTerminalExited } from './handoff/sign-in-terminal-events';
import type { TerminalCommandId } from './handoff/terminal-command-events';
import {
  type ActiveTerminalInputDetail,
  subscribeToActiveTerminalInput,
} from './handoff/terminal-input-events';
import { requestTerminalLaunch, type TerminalLaunchIntent } from './handoff/terminal-launch-events';
import { isBracketedPasteEnabled } from './handoff/terminal-paste-mode';
import { TerminalGate } from './TerminalGate';
import { TerminalNewChatButton } from './TerminalNewChatButton';
import {
  type SessionPanelEdge,
  sessionPanelElementId,
  sessionTabElementId,
  type TerminalTabDescriptor,
  TerminalTabStrip,
} from './TerminalTabStrip';

interface BaseSessionDescriptor {
  readonly id: string;
  readonly ordinal: number;
}
interface TerminalSessionDescriptor extends BaseSessionDescriptor {
  readonly kind: 'terminal';
  readonly launch: TerminalLaunchIntent | null;
  readonly commandId: TerminalCommandId | null;
  readonly title: string | null;
  readonly customLabel: string | null;
  readonly adoptPtyId: string | null;
  readonly adoptFolder: string | null;
  readonly startFolder: string | null;
  readonly restartLaunch: OkTerminalRestartLaunch | null;
  readonly rerunOffered: boolean;
}
interface ThreadSessionDescriptor extends BaseSessionDescriptor {
  readonly kind: 'thread';
  readonly threadId: string;
}
type SessionDescriptor = TerminalSessionDescriptor | ThreadSessionDescriptor;

type SessionOpenProvenance = 'user' | 'restore-seed';

type AgentPaneLaunchRequest = AgentThreadLaunchRequest & {
  readonly onCreated?: never;
  readonly clickedAt?: never;
  readonly onSettled?: (outcome: ThreadLaunchOutcome) => void;
};

type EmptyAgentLaunchState = 'idle' | 'launching' | 'deduped' | 'failed';

const noLaunchesToWatch = (): (() => void) => () => {};
const noWaitingLaunch = (): null => null;

// precedent #project-scope-as-one-unit app-wide: a sign-in shell Home keeps running belongs to the window, so the chat it signs in for must outlive the switch that opening a brain from Home runs.
const signInThreadByPtyId = new Map<string, string>();

function signInThreadIdOf(session: TerminalSessionDescriptor): string | undefined {
  if (session.launch?.signInThreadId !== undefined) return session.launch.signInThreadId;
  return session.adoptPtyId === null ? undefined : signInThreadByPtyId.get(session.adoptPtyId);
}

function applyReorder(
  current: readonly SessionDescriptor[],
  newOrderIds: readonly string[],
): SessionDescriptor[] | null {
  if (newOrderIds.length !== current.length) return null;
  const byId = new Map(current.map((session) => [session.id, session]));
  const next: SessionDescriptor[] = [];
  for (const id of newOrderIds) {
    const session = byId.get(id);
    if (session == null) return null;
    next.push(session);
  }
  if (next.every((session, index) => session === current[index])) return null;
  return next;
}

function makeSessionId(counter: number): string {
  return `terminal-session-${counter}`;
}

function escapeSelector(id: string): string {
  return typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
}

function terminalSessionFocusSelector(id: string): string {
  return `[data-terminal-session="${escapeSelector(id)}"] .xterm-helper-textarea`;
}

function threadSessionFocusSelector(id: string): string {
  return `[data-session-id="${escapeSelector(id)}"] [data-testid="agent-thread-composer"]`;
}

function focusTerminalSession(id: string): boolean {
  if (id === '') return false;
  const terminal = document.querySelector<HTMLElement>(terminalSessionFocusSelector(id));
  terminal?.focus();
  return terminal != null && document.activeElement === terminal;
}

function threadTabFocusElement(id: string, root: ParentNode = document): HTMLElement | null {
  const safeId = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id;
  return root.querySelector<HTMLElement>(`[role="tab"][data-tab-id="${safeId}"]`);
}

function focusThreadComposer(id: string, root: ParentNode = document): boolean {
  const composer = root.querySelector<HTMLElement>(threadSessionFocusSelector(id));
  composer?.focus();
  return composer !== null && document.activeElement === composer;
}

function focusThreadSession(id: string): boolean {
  if (id === '') return false;
  if (focusThreadComposer(id)) return true;
  threadTabFocusElement(id)?.focus();
  return false;
}

function watchFocusDeparture(element: HTMLElement, onDeparture: () => void): () => void {
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget !== null || document.activeElement !== element) onDeparture();
  };
  element.addEventListener('blur', onBlur);
  return () => element.removeEventListener('blur', onBlur);
}

function focusComposerFromFallbackTab(id: string, hostEl: HTMLElement): (() => void) | undefined {
  const tab = threadTabFocusElement(id);
  if (
    tab === null ||
    document.activeElement !== tab ||
    tab.getAttribute('aria-selected') !== 'true'
  ) {
    return;
  }

  const attempt = () => {
    if (
      document.activeElement !== tab ||
      tab.getAttribute('aria-selected') !== 'true' ||
      focusThreadComposer(id, hostEl)
    ) {
      stop();
    }
  };
  const observer = new MutationObserver(attempt);
  const stop = () => {
    observer.disconnect();
    unwatchTab();
  };
  const unwatchTab = watchFocusDeparture(tab, stop);
  observer.observe(hostEl, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['aria-selected', 'class', 'hidden'],
  });
  attempt();
  return stop;
}

type NewChatFocus = {
  readonly threadId: string;
  readonly launchFocus: Element | null;
  readonly request?: AgentPaneLaunchRequest | undefined;
};

type RevealFocus = {
  pendingThreadId: string | null;
  finishForNewChat?: (focus: NewChatFocus) => HTMLElement | null | undefined;
};

const NEW_CHAT_LAUNCHERS =
  '[data-testid^="terminal-new-chat"], [data-testid="agent-thread-settings"]';

function focusMovedSinceLaunch(launchFocus: Element | null): boolean {
  const focused = document.activeElement;
  if (focused === launchFocus) return false;
  const focusOnPage = focused === null || focused === document.body;
  if (launchFocus?.isConnected) {
    return !(focusOnPage && launchFocus.getClientRects().length === 0);
  }
  return !(focusOnPage || focused.closest(NEW_CHAT_LAUNCHERS) !== null);
}

function focusNewChatOnceMounted(
  focus: NewChatFocus,
  hostEl: HTMLElement,
  automaticLanding?: HTMLElement,
): () => void {
  let stopFallbackFocus: (() => void) | undefined;
  const focusMoved = () => {
    if (automaticLanding === undefined) return focusMovedSinceLaunch(focus.launchFocus);
    const focused = document.activeElement;
    return (
      focused !== automaticLanding && !(focused === document.body && !automaticLanding.isConnected)
    );
  };
  const attempt = () => {
    if (focusMoved()) {
      stop();
      return;
    }
    if (focusThreadComposer(focus.threadId)) stop();
  };
  const observer = new MutationObserver(attempt);
  const deadline = window.setTimeout(() => {
    stop();
    if (focusMoved()) return;
    threadTabFocusElement(focus.threadId)?.focus();
    stopFallbackFocus = focusComposerFromFallbackTab(focus.threadId, hostEl);
  }, REVEAL_FOCUS_LANDING_TIMEOUT_MS);
  const stop = () => {
    observer.disconnect();
    window.clearTimeout(deadline);
    unwatchLanding?.();
    stopFallbackFocus?.();
  };
  const unwatchLanding =
    automaticLanding === undefined ? undefined : watchFocusDeparture(automaticLanding, stop);
  observer.observe(hostEl, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['class', 'hidden'],
  });
  attempt();
  return stop;
}

function sessionHoldingFocus(hostEl: HTMLElement): string | null {
  const pane = document.activeElement?.closest<HTMLElement>('[role="tabpanel"][data-session-id]');
  if (pane != null && hostEl.contains(pane)) return pane.dataset.sessionId ?? null;
  const tab = document.activeElement?.closest<HTMLElement>('[role="tab"][data-tab-id]');
  if (tab != null && hostEl.contains(tab)) return tab.dataset.tabId ?? null;
  return null;
}

const MODIFIER_KEYS = new Set([
  'Alt',
  'AltGraph',
  'CapsLock',
  'Control',
  'Fn',
  'FnLock',
  'Hyper',
  'Meta',
  'NumLock',
  'ScrollLock',
  'Shift',
  'Super',
  'Symbol',
  'SymbolLock',
]);

function focusSession(session: SessionDescriptor): boolean {
  if (session.kind === 'terminal') return focusTerminalSession(session.id);
  return focusThreadSession(session.id);
}

function fallbackSessionFocusElement(session: SessionDescriptor): HTMLElement | null {
  return session.kind === 'thread' ? threadTabFocusElement(session.id) : null;
}

function focusInsideHost(hostEl: HTMLElement | null): boolean {
  return hostEl?.contains(document.activeElement) ?? false;
}

function focusRemainsUsable(element: Element | null): boolean {
  return (
    element instanceof HTMLElement &&
    element !== document.body &&
    element.isConnected &&
    element.closest('[inert]') == null &&
    element.getClientRects().length > 0
  );
}

const TERMINAL_SESSION_CONTROL_SELECTOR = 'button, a[href], input, select, textarea, [tabindex]';

function terminalSessionControl(id: string, root: ParentNode = document): HTMLElement | null {
  const session = root.querySelector<HTMLElement>(
    `[data-terminal-session="${escapeSelector(id)}"]`,
  );
  if (session == null) return null;
  for (const candidate of session.querySelectorAll<HTMLElement>(
    TERMINAL_SESSION_CONTROL_SELECTOR,
  )) {
    if (candidate.closest('.xterm') != null) continue;
    if (candidate.tabIndex < 0 || candidate.matches(':disabled')) continue;
    if (focusRemainsUsable(candidate)) return candidate;
  }
  return null;
}

function focusAvailableButton(candidate: HTMLButtonElement | null): HTMLButtonElement | null {
  if (
    candidate == null ||
    candidate.disabled ||
    candidate.tabIndex < 0 ||
    !candidate.isConnected ||
    candidate.closest('[aria-disabled="true"], [hidden], [inert], [aria-hidden="true"]') != null
  ) {
    return null;
  }
  let current: HTMLElement | null = candidate;
  while (current != null) {
    const style = window.getComputedStyle(current);
    if (style.display === 'none' || style.visibility === 'hidden') return null;
    current = current.parentElement;
  }
  candidate.focus();
  return document.activeElement === candidate ? candidate : null;
}

function emptyAgentStateFallbackButton(hostEl: HTMLElement): HTMLButtonElement | null {
  return hostEl.querySelector<HTMLButtonElement>('[data-testid="terminal-new-chat"]');
}

export type SessionSurface = 'terminal-dock' | 'agents-panel' | 'terminal-window';

function chordTargetsHost(hostEl: HTMLElement | null, isWindow: boolean): boolean {
  return isWindow || focusInsideHost(hostEl);
}

function terminalTabIcon(): ReactNode {
  return (
    <SquareTerminalIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
  );
}

interface SessionsHostSharedProps {
  readonly bridge: OkDesktopBridge | null;
  readonly terminalCapable?: boolean;
  readonly terminalPlacement?: TerminalPlacement;
  readonly onTerminalPlacementChange?: (placement: TerminalPlacement) => void;
  readonly terminalRestoreRevealNonce?: number;
  readonly visible: boolean;
  readonly wideVisible?: boolean;
  readonly onVisibleChange: (visible: boolean, reason?: 'session-close') => void;
  readonly onPreferredSessionHostReady?: () => void;
  readonly selectedShortcut?: SelectedTerminalShortcutHandoff;
  readonly launch?: TerminalLaunchIntent | null;
  readonly commandLaunch?: { readonly id: TerminalCommandId; readonly nonce: number } | null;
  readonly chatLaunches?: ChatLaunches | null;
  readonly focusRevealRequestNonce?: number;
  readonly installedClis?: Partial<Record<TerminalCli, boolean>>;
  readonly container: HTMLElement | null;
  readonly isShowing: boolean;
  readonly revealFocusHold?: boolean;
  readonly onRequestEditorFocus: () => void;
}

type SessionsHostProps = SessionsHostSharedProps &
  (
    | {
        readonly surface: Extract<SessionSurface, 'agents-panel'>;
        readonly agentsVisibilityRestoreSettled: boolean;
        readonly dockOrderRestoreHold?: boolean;
      }
    | {
        readonly surface: Extract<SessionSurface, 'terminal-dock' | 'terminal-window'>;
        readonly agentsVisibilityRestoreSettled?: never;
        readonly dockOrderRestoreHold?: never;
      }
  );

const REVEAL_FOCUS_LANDING_TIMEOUT_MS = 5_000;

function closeHistory(
  setOpen: (open: boolean) => void,
  focus: 'always' | 'if-panel-focused' | 'never',
  panelId: string,
  toggleRef: RefObject<HTMLButtonElement | null>,
) {
  const shouldRestoreFocus =
    focus === 'always' ||
    (focus === 'if-panel-focused' &&
      document.getElementById(panelId)?.contains(document.activeElement) === true);
  setOpen(false);
  if (shouldRestoreFocus) queueMicrotask(() => toggleRef.current?.focus());
}

const MAX_HOST_STATE_REPORTS = 20;

export function SessionsHost({
  bridge,
  terminalCapable = false,
  surface,
  terminalPlacement = 'bottom',
  onTerminalPlacementChange,
  terminalRestoreRevealNonce = 0,
  visible,
  wideVisible = visible,
  onVisibleChange,
  onPreferredSessionHostReady,
  selectedShortcut,
  agentsVisibilityRestoreSettled,
  dockOrderRestoreHold = false,
  launch = null,
  commandLaunch = null,
  chatLaunches = null,
  focusRevealRequestNonce = 0,
  installedClis,
  container,
  isShowing,
  revealFocusHold = false,
  onRequestEditorFocus,
}: SessionsHostProps) {
  const { t, i18n } = useLingui();
  const configureAgents = useAgentSettingsOpener();
  const configureAgentsRef = useRef(configureAgents);
  const waitingThreadLaunch = useSyncExternalStore(
    chatLaunches?.subscribe ?? noLaunchesToWatch,
    chatLaunches?.waiting ?? noWaitingLaunch,
  );
  const chatHost = useAgentChatHost();

  const isWindow = surface === 'terminal-window';
  const hostThreads = surface === 'agents-panel';
  const hostTerminals = !hostThreads;
  const terminalAvailable = hostTerminals && terminalCapable && bridge?.terminal != null;
  const edge: SessionPanelEdge = hostThreads ? 'right' : terminalPlacement;
  const persistSurface: DockSurface = hostThreads ? 'agents' : 'terminal';
  const persistedPanelLevel = hostThreads && wideVisible;
  const persistsOrder = !isWindow;
  const shortcutPlatform: ShortcutPlatform | undefined =
    bridge?.platform === 'darwin'
      ? 'mac'
      : bridge?.platform === 'linux' || bridge?.platform === 'win32'
        ? 'windowsLinux'
        : undefined;

  const [hostEl] = useState<HTMLDivElement | null>(() => {
    if (typeof document === 'undefined') return null;
    const el = document.createElement('div');
    el.className = 'flex min-h-0 flex-1 flex-col overflow-hidden';
    markSessionTabsHost(el);
    return el;
  });

  const [attachedHostEl, setAttachedHostEl] = useState<HTMLDivElement | null>(null);
  const hostStateReportsRef = useRef(0);

  useLayoutEffect(() => {
    if (hostEl == null) return;
    return () => hostEl.remove();
  }, [hostEl]);

  useLayoutEffect(() => {
    if (hostEl == null || container == null) return;
    if (hostEl.parentElement !== container) container.appendChild(hostEl);
    setAttachedHostEl(hostEl);
  }, [hostEl, container]);

  const [historyOpen, setHistoryOpen] = useState(false);
  const chatHistorySide = useChatHistorySide();
  const { mode: historyMode, remeasure: remeasureHistoryMode } = useHistoryPresentationMode(
    container,
    hostThreads,
  );
  const historyPanelId = useId();
  const historyToggleRef = useRef<HTMLButtonElement>(null);
  const previousHistoryModeRef = useRef(historyMode);

  useLayoutEffect(() => {
    const previousMode = previousHistoryModeRef.current;
    previousHistoryModeRef.current = historyMode;
    if (historyOpen && previousMode === 'docked' && historyMode === 'cover') {
      closeHistory(setHistoryOpen, 'if-panel-focused', historyPanelId, historyToggleRef);
    }
  }, [historyMode, historyOpen, historyPanelId]);
  const canRehydrate = hostTerminals && typeof bridge?.terminal?.list === 'function';
  const restoresDesktopDockOrder =
    hostThreads && typeof bridge?.terminal?.getDockState === 'function';

  const coldSeedTerminal = !canRehydrate && terminalAvailable && visible;

  const [webReloadOrder] = useState<AgentsDockSessionOrder | null>(() => {
    if (canRehydrate || !persistsOrder || coldSeedTerminal) return null;
    return typeof bridge?.terminal?.getDockState === 'function'
      ? null
      : readWebDockSessionOrder(persistSurface);
  });
  const reloadOrderRef = useRef<readonly string[]>(webReloadOrder?.order ?? []);
  const pendingActiveKeyRef = useRef<string | null>(webReloadOrder?.activeKey ?? null);
  const savedActiveKeyRef = useRef<string | null>(webReloadOrder?.activeKey ?? null);
  const pendingSplitRef = useRef<OkAgentsSplit | null>(webReloadOrder?.split ?? null);
  const reopeningThreadIdsRef = useRef(new Set<string>());
  const engagedSessionIdRef = useRef<string | null>(null);
  const stopRestoredFocusRef = useRef<(() => void) | null>(null);
  const savedChatsRestoredRef = useRef(false);
  const awaitingRestoredChatsRef = useRef(false);
  const requestedThreadIdRef = useRef<string | null>(null);
  const [sessions, setSessions] = useState<readonly SessionDescriptor[]>(() =>
    coldSeedTerminal
      ? [
          {
            kind: 'terminal',
            id: makeSessionId(1),
            launch,
            commandId: null,
            title: null,
            customLabel: null,
            ordinal: 1,
            adoptPtyId: null,
            adoptFolder: null,
            startFolder: null,
            restartLaunch: restartLaunchOf(launch),
            rerunOffered: false,
          },
        ]
      : [],
  );
  const [activeSessionId, setActiveSessionId] = useState(() =>
    coldSeedTerminal ? makeSessionId(1) : '',
  );
  const [splitPair, setSplitPair] = useState<SplitPair | null>(null);
  const splitPairRef = useRef(splitPair);
  const [trackedActiveSessionId, setTrackedActiveSessionId] = useState(activeSessionId);
  const [previousActiveSessionId, setPreviousActiveSessionId] = useState<string | null>(null);
  const [splitBoxRef, splitBox] = useElementBox();
  let nextSplitPair = splitPair;
  if (hostThreads && activeSessionId !== trackedActiveSessionId) {
    setTrackedActiveSessionId(activeSessionId);
    setPreviousActiveSessionId(trackedActiveSessionId === '' ? null : trackedActiveSessionId);
    if (nextSplitPair !== null && !splitPairHas(nextSplitPair, activeSessionId)) {
      nextSplitPair = splitPairHas(nextSplitPair, trackedActiveSessionId)
        ? replaceInSplitPair(nextSplitPair, trackedActiveSessionId, activeSessionId)
        : null;
    }
  }
  const splitSurvivor =
    nextSplitPair === null
      ? undefined
      : splitPairSurvivor(nextSplitPair, (id) => sessions.some((session) => session.id === id));
  if (nextSplitPair !== null && splitSurvivor !== undefined) {
    nextSplitPair = null;
    if (splitSurvivor !== null && !sessions.some((session) => session.id === activeSessionId)) {
      setActiveSessionId(splitSurvivor);
    }
  }
  if (nextSplitPair !== splitPair) setSplitPair(nextSplitPair);
  const [rehydrationSettled, setRehydrationSettled] = useState(
    !canRehydrate && !restoresDesktopDockOrder,
  );
  const rehydratedRef = useRef(false);
  const activeSessionIdRef = useRef(activeSessionId);
  const sessionsRef = useRef(sessions);
  const sessionCounterRef = useRef(coldSeedTerminal ? 1 : 0);
  const lastHandledLaunchNonceRef = useRef<number | null>(
    coldSeedTerminal && launch ? launch.nonce : null,
  );
  const seedOwedRef = useRef(false);
  const terminalLaunchBeforeSeedRef = useRef<readonly SessionDescriptor[] | null>(null);
  const seededThreadLaunchRef = useRef<{
    agentKey: string;
    connectionGeneration: number;
  } | null>(null);
  const seededThreadIdRef = useRef<string | null>(null);
  const initialVisibleSeedAttemptedRef = useRef(false);
  const [emptyAgentLaunchState, setEmptyAgentLaunchState] = useState<EmptyAgentLaunchState>('idle');
  const pendingAgentLaunchRequestRef = useRef<AgentPaneLaunchRequest | null>(null);
  const pendingNewChatRequestsRef = useRef(new Set<AgentPaneLaunchRequest>());
  const retryAgentLaunchRequestRef = useRef<AgentPaneLaunchRequest | null>(null);
  const emptyAgentActionButtonRef = useRef<HTMLButtonElement>(null);
  const revealFocusRef = useRef<RevealFocus | null>(null);
  const revealFocusWasShowingRef = useRef(false);
  const retryFocusRequestedRef = useRef(false);
  const newChatFocusRef = useRef<NewChatFocus | null>(null);
  const restoreAbandonedRef = useRef(false);
  const restoreUnreadRef = useRef(false);
  const userArrangedRef = useRef(false);
  const rosterPopulatedRef = useRef(false);
  const persistDeclineLoggedRef = useRef(false);
  const persistSuppressedRef = useRef<() => boolean>(() => false);
  const lastHandledCommandNonceRef = useRef<number | null>(null);
  const prevVisibleRef = useRef(isWindow ? false : visible);
  const revealFocusRequestedRef = useRef(false);
  const revealFocusRequestNonceRef = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!visible) revealFocusRequestedRef.current = false;
    const handledNonce = revealFocusRequestNonceRef.current;
    if (handledNonce === focusRevealRequestNonce) return;
    revealFocusRequestNonceRef.current = focusRevealRequestNonce;
    if (focusRevealRequestNonce > 0 && visible && (handledNonce === null || !isShowing))
      revealFocusRequestedRef.current = true;
  }, [focusRevealRequestNonce, visible, isShowing]);
  const consumedRestoreRevealNonceRef = useRef(terminalRestoreRevealNonce);
  const ptyIdBySessionRef = useRef(new Map<string, string>());
  const stripLaunchNonceRef = useRef(0);

  const revealFocusHoldRef = useRef(revealFocusHold);
  useLayoutEffect(() => {
    revealFocusHoldRef.current = revealFocusHold;
  }, [revealFocusHold]);

  useLayoutEffect(() => {
    const revealing = isShowing && !revealFocusWasShowingRef.current;
    revealFocusWasShowingRef.current = isShowing;
    if (revealing) revealFocusRef.current = { pendingThreadId: null };
    if (!isShowing) revealFocusRef.current = null;
  }, [isShowing]);

  const openThreadTabs = useOpenAgentThreadTabs();
  const agentThreads = useAgentThreads();
  const listStatus = useAgentThreadListStatus();
  const threadScope = useAgentThreadScope();
  const threadConnection = useAgentThreadConnection();
  useEffect(() => {
    void threadScope;
    initialVisibleSeedAttemptedRef.current = false;
    pendingAgentLaunchRequestRef.current = null;
    pendingNewChatRequestsRef.current.clear();
    retryAgentLaunchRequestRef.current = null;
    retryFocusRequestedRef.current = false;
    setEmptyAgentLaunchState('idle');
  }, [threadScope]);
  useEffect(() => {
    if (!retryFocusRequestedRef.current) return;
    if (emptyAgentLaunchState !== 'failed' && emptyAgentLaunchState !== 'deduped') return;
    const frame = window.requestAnimationFrame(() => {
      retryFocusRequestedRef.current = false;
      emptyAgentActionButtonRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [emptyAgentLaunchState]);
  useEffect(() => {
    if (hostThreads && !visible && historyOpen)
      closeHistory(setHistoryOpen, 'never', historyPanelId, historyToggleRef);
  }, [historyOpen, historyPanelId, hostThreads, visible]);
  useEffect(() => {
    if (hostThreads && visible) preloadThreadView();
  }, [hostThreads, visible]);
  const threadConnectionDown = threadConnection === 'connecting' || threadConnection === 'closed';
  const agentCatalog = useAgentCatalogQuery(hostThreads);
  const registeredAgents = useRegisteredAgents();
  const enabledOverrides = useEnabledOverrides();
  const enabledRegisteredAgents = enabledThreadAgents(registeredAgents, enabledOverrides);
  const defaultRegisteredAgent = useDefaultRegisteredAgent();
  const effectiveDefaultAgent = effectiveChatAgent(
    registeredAgents,
    enabledOverrides,
    defaultRegisteredAgent,
  );
  const registeredAgentKeys = new Set(
    registeredAgents.map((agent) => `${agent.source}:${agent.id}`),
  );
  const detectedAgentRegistrationPending = detectedHarnessAgents(
    agentCatalog.data?.agents ?? [],
  ).some((agent) => !registeredAgentKeys.has(`${agent.source}:${agent.id}`));
  const refetchAgentCatalog = () => {
    void agentCatalog.refetch();
  };
  const agentCatalogFailed = agentCatalog.isError;
  const agentOptionsSettled = !agentCatalog.isLoading && !detectedAgentRegistrationPending;
  const liveThreadCount = openThreadTabs.filter((info) => info.archived !== true).length;
  const threadInfoById = new Map(openThreadTabs.map((info) => [info.threadId, info]));
  const openThreadIds = new Set(threadInfoById.keys());

  function selectHistoryThread(threadId: string) {
    noteUserArrangement();
    pendingActiveKeyRef.current = null;
    reopeningThreadIdsRef.current.delete(threadId);
    const openSession = sessionsRef.current.find(
      (session) => session.kind === 'thread' && session.threadId === threadId,
    );
    if (openSession != null) {
      requestedThreadIdRef.current = null;
      setActiveSessionId(openSession.id);
      queueMicrotask(() => focusSession(openSession));
      return;
    }
    requestedThreadIdRef.current = threadId;
    getAgentThreadClient().openArchivedThread(threadId, clickStamp());
  }

  function openRequestedChat(threadId: string) {
    dismissCoveringHistory();
    requestHostPaneReveal();
    if (agentThreads.some((info) => info.threadId === threadId)) {
      selectHistoryThread(threadId);
      return;
    }
    requestedThreadIdRef.current = threadId;
    void getAgentThreadClient()
      .refreshThreads()
      .then(
        () => selectHistoryThreadRef.current(threadId),
        () => {
          if (requestedThreadIdRef.current === threadId) requestedThreadIdRef.current = null;
        },
      );
  }

  function dismissHistory(reason: 'explicit' | 'selection') {
    closeHistory(
      setHistoryOpen,
      reason === 'explicit' ? 'always' : 'never',
      historyPanelId,
      historyToggleRef,
    );
  }

  function setHistoryOpenForPane(open: boolean) {
    if (open) remeasureHistoryMode();
    setHistoryOpen(open);
  }

  function dismissCoveringHistory() {
    if (hostThreads && historyOpen && historyMode === 'cover')
      closeHistory(setHistoryOpen, 'never', historyPanelId, historyToggleRef);
  }

  function dockPersistSuppressed(): boolean {
    if (!persistsOrder) return true;
    if (!rehydrationSettled) return true;
    if (restoreUnreadRef.current && !userArrangedRef.current) {
      if (!persistDeclineLoggedRef.current) {
        persistDeclineLoggedRef.current = true;
        console.warn(
          `[${hostThreads ? 'agents' : 'terminal'}] dock persistence withheld: the restore did not complete, so the saved tab set is left untouched`,
        );
      }
      return true;
    }
    return false;
  }

  function persistDockOrderNow() {
    if (dockPersistSuppressed()) return;
    const ptyMap = ptyIdBySessionRef.current;
    const order = sessionsRef.current
      .map((session) => computePersistKey(session, ptyMap))
      .filter((key): key is string => key != null);
    const active = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
    const activeKey = active != null ? computePersistKey(active, ptyMap) : null;
    const snapshot = buildTerminalRestartSnapshot(sessionsRef.current, activeSessionIdRef.current);
    writeDockSessionOrder(bridge, 'terminal', { order, activeKey }, snapshot);
  }

  function setSessionPtyId(id: string, ptyId: string | null) {
    if (ptyId === null) {
      ptyIdBySessionRef.current.delete(id);
      publishReusableSessionFrom(sessionsRef.current, activeSessionIdRef.current);
      return;
    }
    ptyIdBySessionRef.current.set(id, ptyId);
    publishReusableSessionFrom(sessionsRef.current, activeSessionIdRef.current);
    const session = sessionsRef.current.find((s) => s.id === id);
    if (session != null && session.kind === 'terminal') {
      const signInThreadId = signInThreadIdOf(session);
      if (signInThreadId !== undefined) {
        if (session.adoptPtyId === null || session.adoptPtyId === ptyId) {
          signInThreadByPtyId.set(ptyId, signInThreadId);
        } else {
          notifySignInExitOnce(session);
        }
      }
      bridge?.terminal?.setMeta?.(ptyId, {
        ordinal: session.ordinal,
        customLabel: session.customLabel,
        ...(session.restartLaunch === null
          ? {}
          : { launch: session.restartLaunch, rerunOffered: session.rerunOffered }),
      });
    }
    persistDockOrderNow();
  }

  function openSession(
    launchForSession: TerminalLaunchIntent | null,
    commandForSession: TerminalCommandId | null = null,
    provenance: SessionOpenProvenance,
  ) {
    if (provenance === 'user') noteUserArrangement();
    pendingActiveKeyRef.current = null;
    const ordinal = ++sessionCounterRef.current;
    const id = makeSessionId(ordinal);
    setSessions((prev) => [
      ...prev,
      {
        kind: 'terminal',
        id,
        launch: launchForSession,
        commandId: commandForSession,
        title: null,
        customLabel: null,
        ordinal,
        adoptPtyId: null,
        adoptFolder: null,
        startFolder: null,
        restartLaunch: restartLaunchOf(launchForSession),
        rerunOffered: false,
      },
    ]);
    setActiveSessionId(id);
  }

  function runRestoredLaunch(id: string) {
    const session = sessionsRef.current.find((s) => s.id === id);
    if (session?.kind !== 'terminal' || session.restartLaunch === null) return;
    stripLaunchNonceRef.current += 1;
    const launchAgain = {
      prompt: null,
      cli: session.restartLaunch.cli,
      nonce: stripLaunchNonceRef.current,
    };
    setSessions((prev) =>
      prev.map((s) =>
        s.id === id && s.kind === 'terminal'
          ? {
              ...s,
              launch: launchAgain,
              commandId: null,
              rerunOffered: false,
              adoptPtyId: null,
              adoptFolder: null,
            }
          : s,
      ),
    );
  }

  function dismissRestoredLaunch(id: string) {
    setSessions((prev) =>
      prev.map((s) =>
        s.id === id && s.kind === 'terminal'
          ? { ...s, restartLaunch: null, rerunOffered: false }
          : s,
      ),
    );
    const ptyId = ptyIdBySessionRef.current.get(id);
    if (ptyId != null) bridge?.terminal?.setMeta?.(ptyId, { launch: null });
  }

  const stickyAgentId = useStickyAgent();
  const preferBareTerminal = usePreferBareTerminal();

  const selection = resolveLauncherSelection({
    sticky: stickyAgentId,
    effectiveThreadAgent: effectiveDefaultAgent,
    enabledClis: enabledTerminalClis(enabledOverrides, installedClis ?? {}),
    enabledDesktopTargets: [],
    installedClis: installedClis ?? {},
    terminalAvailable,
    threadsAvailable: hostThreads,
    desktopSelectable: false,
    preferBareTerminal,
    bareTerminalFallback: true,
  });
  const pickedCli = parseStickyCliId(stickyAgentId);
  const newSessionChoice: NewSessionChoice =
    selection.kind === 'thread'
      ? { kind: 'agent', agent: selection.agent }
      : selection.kind === 'cli'
        ? selection.cli === pickedCli
          ? { kind: 'cli', cli: selection.cli }
          : { kind: 'terminal' }
        : selection.kind === 'terminal'
          ? { kind: 'terminal' }
          : { kind: 'agent', agent: null };
  function hasNewSessionDestinationFor(kind: LauncherSelection['kind']): boolean {
    return kind !== 'none' || configureAgents !== undefined;
  }
  const hasNewSessionDestination = hasNewSessionDestinationFor(selection.kind);

  function openNewChatSession(cli: TerminalCli, provenance: SessionOpenProvenance) {
    stripLaunchNonceRef.current += 1;
    openSession({ prompt: null, cli, nonce: stripLaunchNonceRef.current }, null, provenance);
  }

  function launchAgentForPane(
    request: AgentPaneLaunchRequest,
    provenance: SessionOpenProvenance,
    onCreated?: (info: ThreadInfo) => void,
    requestClickedAt?: number,
  ) {
    const clickedAt = requestClickedAt ?? clickStamp();
    const tracksEmptyPane = hostThreads && sessionsRef.current.length === 0;
    const previousPendingRequest = pendingAgentLaunchRequestRef.current;
    if (tracksEmptyPane) {
      pendingAgentLaunchRequestRef.current = request;
      setEmptyAgentLaunchState('launching');
    }
    const { onSettled, ...launch } = request;
    return (chatLaunches?.launch ?? launchChat)({
      ...launch,
      agent: { source: request.agent.source, id: request.agent.id },
      clickedAt,
      entryPoint: launch.entryPoint ?? (provenance === 'user' ? 'sessions' : 'seed'),
      onCreated: (info) => {
        if (provenance === 'user') {
          noteUserArrangement();
          pendingActiveKeyRef.current = null;
        }
        onCreated?.(info);
      },
    }).then((result) => {
      const outcome = result.kind;
      onSettled?.(outcome);
      if (
        !tracksEmptyPane ||
        sessionsRef.current.length > 0 ||
        pendingAgentLaunchRequestRef.current !== request
      )
        return result;
      switch (outcome) {
        case 'failed':
          pendingAgentLaunchRequestRef.current = null;
          retryAgentLaunchRequestRef.current = request;
          setEmptyAgentLaunchState('failed');
          return result;
        case 'deduped':
          if (previousPendingRequest !== null) {
            pendingAgentLaunchRequestRef.current = previousPendingRequest;
            setEmptyAgentLaunchState('launching');
          } else {
            pendingAgentLaunchRequestRef.current = null;
            retryAgentLaunchRequestRef.current = request;
            setEmptyAgentLaunchState('deduped');
          }
          return result;
        case 'started':
          return result;
        default:
          return assertNeverThreadLaunchOutcome(outcome);
      }
    });
  }

  function retryFailedAgentLaunch() {
    dismissCoveringHistory();
    retryFocusRequestedRef.current = true;
    const request = retryAgentLaunchRequestRef.current;
    if (request === null) {
      launchSelectedNewTab();
      return;
    }
    void launchAgentForPane(request, 'user', focusNewChatOnceCreated());
  }

  function focusNewChatOnceCreated(request?: AgentPaneLaunchRequest): (info: ThreadInfo) => void {
    const launchFocus = document.activeElement;
    return (info) => {
      newChatFocusRef.current = { threadId: info.threadId, launchFocus, request };
    };
  }

  function launchSelectedNewTab() {
    if (!hasNewSessionDestination) return;
    dismissCoveringHistory();
    if (newSessionChoice.kind === 'terminal') openSession(null, null, 'user');
    else if (newSessionChoice.kind === 'cli') openNewChatSession(newSessionChoice.cli, 'user');
    else if (newSessionChoice.kind === 'agent' && newSessionChoice.agent != null) {
      const request = { agent: newSessionChoice.agent };
      const pendingRequests = pendingNewChatRequestsRef.current;
      pendingRequests.add(request);
      void launchAgentForPane(request, 'user', focusNewChatOnceCreated(request)).finally(() => {
        pendingRequests.delete(request);
      });
    } else configureAgents?.();
  }

  function seedOnReveal(): boolean {
    if (hostThreads) {
      if (newSessionChoice.kind !== 'agent' || newSessionChoice.agent == null) return false;
      const agent = newSessionChoice.agent;
      const seededLaunch = {
        agentKey: chatAgentKey(agent),
        connectionGeneration: getAgentThreadClient().getConnectionGeneration(),
      };
      seededThreadIdRef.current = null;
      seededThreadLaunchRef.current = seededLaunch;
      void launchAgentForPane({ agent }, 'restore-seed', (info) => {
        if (seededThreadLaunchRef.current !== seededLaunch) return;
        seededThreadIdRef.current = info.threadId;
        seededThreadLaunchRef.current = null;
      }).then(({ kind }) => {
        if (kind !== 'started' && seededThreadLaunchRef.current === seededLaunch)
          seededThreadLaunchRef.current = null;
      });
      return true;
    }
    if (newSessionChoice.kind === 'terminal') openSession(null, null, 'restore-seed');
    else if (newSessionChoice.kind === 'cli')
      openNewChatSession(newSessionChoice.cli, 'restore-seed');
    return true;
  }

  const askAiSelection = resolveLauncherSelection({
    sticky: stickyAgentId,
    effectiveThreadAgent: effectiveDefaultAgent,
    enabledClis: enabledTerminalClis(enabledOverrides, installedClis ?? {}),
    enabledDesktopTargets: [],
    installedClis: installedClis ?? {},
    terminalAvailable: terminalCapable,
    threadsAvailable: !isWindow,
    desktopSelectable: false,
    preferBareTerminal: false,
    bareTerminalFallback: false,
  });

  const agentsTargetedSelection = resolveLauncherSelection({
    sticky: stickyAgentId,
    effectiveThreadAgent: effectiveDefaultAgent,
    enabledClis: [],
    enabledDesktopTargets: [],
    installedClis: {},
    terminalAvailable: false,
    threadsAvailable: hostThreads,
    desktopSelectable: false,
    preferBareTerminal: false,
    bareTerminalFallback: false,
  });

  const preferredSessionSelection = usePreferredSessionSelection({
    installedClis: installedClis ?? {},
    terminalAvailable: terminalCapable,
    threadsAvailable: !isWindow,
  });

  function claimsSessionKind(kind: LauncherSelection['kind']): boolean {
    if (isWindow) return true;
    return LAUNCHER_KIND_PANE[kind] === (hostThreads ? 'agents' : 'terminal');
  }

  function publishReusableSessionFrom(sessionList: readonly SessionDescriptor[], activeId: string) {
    const active = sessionList.find((s) => s.id === activeId);
    if (active == null) {
      publishReusableSession(persistSurface, null);
      return;
    }
    if (active.kind === 'thread') {
      const info = threadInfoById.get(active.threadId);
      publishReusableSession(persistSurface, {
        id: active.id,
        kind: 'thread',
        label: info?.agent.name ?? t`the open agent`,
        agentId: info?.agent.id ?? '',
        iconUrl: info?.agent.iconUrl,
      });
      return;
    }
    const livePtyId = ptyIdBySessionRef.current.get(active.id);
    const cli = active.launch?.cli;
    if (livePtyId == null || bridge?.terminal == null || cli == null) {
      publishReusableSession(persistSurface, null);
      return;
    }
    publishReusableSession(persistSurface, {
      id: active.id,
      kind: 'terminal',
      label: TERMINAL_CLIS[cli].displayName,
      cli,
    });
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: publishes from the state it is passed; `openThreadTabs` is a label input, read via threadInfoById
  useEffect(() => {
    publishReusableSessionFrom(sessions, activeSessionId);
  }, [activeSessionId, sessions, openThreadTabs]);

  function requestHostPaneReveal() {
    if (!visible) onVisibleChange(true);
    else if (hostThreads) paneVisibilityStore.request('agents', true);
  }

  function revealForReuse() {
    dismissCoveringHistory();
    requestHostPaneReveal();
  }

  function dispatchAskAi(
    { text, newTab, submit, target, passage, scratchText }: ActiveTerminalInputDetail,
    delivery: 'event' | 'startup' = 'event',
  ): boolean | Promise<unknown> {
    const passageDraft: ThreadDraftContent | undefined =
      passage === undefined ? undefined : { attachments: [passage] };
    const selection = target === 'agents' ? agentsTargetedSelection : askAiSelection;
    if (target === 'agents') {
      if (!hostThreads) return false;
    } else if (!claimsSessionKind(selection.kind)) return false;
    if (newTab && !hasNewSessionDestinationFor(selection.kind)) return false;
    if (delivery === 'startup' && selection.kind === 'cli') onVisibleChange(true);
    else requestHostPaneReveal();
    dismissCoveringHistory();
    const activeId = activeSessionIdRef.current;
    const active = sessionsRef.current.find((s) => s.id === activeId);
    if (!newTab && active != null) {
      if (active.kind === 'thread') {
        if (passageDraft === undefined) stageThreadDraft(active.threadId, text);
        else stageThreadDraftContent(active.threadId, passageDraft);
        if (submit) requestThreadDraftSend(active.threadId);
        queueMicrotask(() => focusSession(active));
        return true;
      }
      const livePtyId = ptyIdBySessionRef.current.get(active.id);
      const terminal = bridge?.terminal;
      if (livePtyId != null && terminal != null && active.launch?.cli != null) {
        terminal.input(
          livePtyId,
          buildTerminalInputBytes(text, isBracketedPasteEnabled(livePtyId)),
        );
        revealForReuse();
        queueMicrotask(() => focusTerminalSession(activeId));
        return true;
      }
    }
    if (selection.kind === 'thread') {
      const agent = { source: selection.agent.source, id: selection.agent.id };
      return submit
        ? launchAgentForPane(
            passageDraft === undefined
              ? { agent, prompt: text }
              : { agent, attachments: passageDraft.attachments },
            'user',
          )
        : launchAgentForPane(
            {
              agent,
              stageDraft: passageDraft ?? text,
            },
            'user',
          );
    } else if (selection.kind === 'cli') {
      const scratch = scratchText === undefined ? {} : { scratchPrompt: scratchText };
      if (delivery === 'startup') {
        openSession(
          {
            cli: selection.cli,
            prompt: null,
            stagePaste: text,
            nonce: ++stripLaunchNonceRef.current,
            ...scratch,
          },
          null,
          'user',
        );
        terminalLaunchBeforeSeedRef.current = sessionsRef.current;
      } else {
        requestTerminalLaunch(text, selection.cli, { stage: !submit, ...scratch });
      }
    } else {
      configureAgents?.();
    }
    return true;
  }

  function pickNewChatCli(cli: TerminalCli) {
    dismissCoveringHistory();
    writePreferBareTerminal(false);
    saveStickyAgent(terminalCliId(cli));
    openNewChatSession(cli, 'user');
  }

  function pickNewChatTerminal() {
    dismissCoveringHistory();
    writePreferBareTerminal(true);
    openSession(null, null, 'user');
  }

  function rememberAgentChoice(agent: RegisteredAgent) {
    registerAgent(agent);
    writePreferBareTerminal(false);
    saveStickyAgent(threadAgentId(agent));
  }

  function openChatWithAgent(agent: RegisteredAgent) {
    rememberAgentChoice(agent);
    void launchAgentForPane(
      { agent, entryPoint: 'thread-view' },
      'user',
      focusNewChatOnceCreated(),
    );
  }

  function switchThreadAgent(threadId: string, agent: RegisteredAgent) {
    if (switchingThreads.has(threadId)) return;
    const draft = readThreadDraft(threadId);
    if (draft?.uploadsPending === true) return;
    rememberAgentChoice(agent);
    const request: AgentPaneLaunchRequest = {
      agent,
      entryPoint: 'thread-view',
      ...(draft !== null && !isEmptyThreadDraft(draft) && draft.doc !== null
        ? { stageDraft: { doc: draft.doc, attachments: draft.attachments } }
        : {}),
    };
    const switchingClient = getAgentThreadClient();
    setSwitchingThreads((previous) => new Set(previous).add(threadId));
    void launchAgentForPane(request, 'user', focusNewChatOnceCreated()).then(({ kind }) => {
      setSwitchingThreads((previous) => {
        if (!previous.has(threadId)) return previous;
        const next = new Set(previous);
        next.delete(threadId);
        return next;
      });
      if (kind === 'started') switchingClient.closeThread(threadId);
    });
  }

  function setSessionTitle(id: string, title: string) {
    const next = title.trim() === '' ? null : title.trim();
    setSessions((prev) => {
      if (
        !prev.some(
          (session) => session.id === id && session.kind === 'terminal' && session.title !== next,
        )
      )
        return prev;
      return prev.map((session) =>
        session.id === id && session.kind === 'terminal' ? { ...session, title: next } : session,
      );
    });
  }

  function renameSession(id: string, label: string) {
    const session = sessionsRef.current.find((s) => s.id === id);
    if (session == null) return;
    if (session.kind === 'thread') {
      getAgentThreadClient().renameThread(session.threadId, label);
      return;
    }
    const next = label.trim() === '' ? null : label.trim();
    setSessions((prev) => {
      if (!prev.some((s) => s.id === id && s.kind === 'terminal' && s.customLabel !== next))
        return prev;
      return prev.map((s) =>
        s.id === id && s.kind === 'terminal' ? { ...s, customLabel: next } : s,
      );
    });
    const ptyId = ptyIdBySessionRef.current.get(id);
    if (ptyId != null) bridge?.terminal?.setMeta?.(ptyId, { customLabel: next });
  }

  function sessionLabel(session: SessionDescriptor): string {
    if (session.kind === 'terminal') {
      return session.customLabel ?? session.title ?? t`Terminal ${session.ordinal}`;
    }
    return threadInfoById.get(session.threadId)?.title ?? t`Agent`;
  }

  const dragActiveRef = useRef(false);
  const announcerRef = useRef<HTMLSpanElement>(null);
  const dockAnnouncementsRef = useRef<LiveRegionQueue | null>(null);
  useEffect(() => {
    const queue = createLiveRegionQueue({
      region: () => announcerRef.current,
      spacingMs: DOCK_ANNOUNCE_SPACING_MS,
    });
    dockAnnouncementsRef.current = queue;
    return () => {
      queue.dispose();
      dockAnnouncementsRef.current = null;
    };
  }, []);

  function noteUserArrangement() {
    if (persistDeclineLoggedRef.current) {
      console.warn(
        `[${hostThreads ? 'agents' : 'terminal'}] dock persistence resumed: a user arrangement established the tab set the restore did not`,
      );
    }
    userArrangedRef.current = true;
    persistDeclineLoggedRef.current = false;
  }

  function reorderSessions(newOrderIds: readonly string[]) {
    if (applyReorder(sessionsRef.current, newOrderIds) != null) noteUserArrangement();
    setSessions((prev) => applyReorder(prev, newOrderIds) ?? prev);
    const orderedPtyIds = newOrderIds
      .map((id) => ptyIdBySessionRef.current.get(id))
      .filter((ptyId): ptyId is string => ptyId != null);
    if (orderedPtyIds.length > 0) bridge?.terminal?.setOrder?.(orderedPtyIds);
  }

  function moveActiveSession(direction: -1 | 1): string | null {
    const current = sessionsRef.current;
    const from = current.findIndex((session) => session.id === activeSessionIdRef.current);
    if (from < 0) return null;
    const to = from + direction;
    if (to < 0 || to >= current.length) return null;
    const ids = current.map((session) => session.id);
    const [movedId] = ids.splice(from, 1);
    ids.splice(to, 0, movedId);
    reorderSessions(ids);
    return movedId;
  }
  function placeOfSession(id: string): { label: string; position: number; total: number } | null {
    const current = sessionsRef.current;
    const index = current.findIndex((session) => session.id === id);
    if (index < 0) return null;
    return { label: sessionLabel(current[index]), position: index + 1, total: current.length };
  }
  const preferredLaunchesBeforeRestoreRef = useRef(0);
  function launchPreferredSession() {
    if (!claimsSessionKind(preferredSessionSelection.kind)) return;
    requestHostPaneReveal();
    if (!rehydrationSettled) {
      preferredLaunchesBeforeRestoreRef.current += 1;
      return;
    }
    launchSelectedNewTab();
  }

  const noteUserArrangementRef = useRef(noteUserArrangement);
  const moveActiveSessionRef = useRef(moveActiveSession);
  const placeOfSessionRef = useRef(placeOfSession);
  const openSessionRef = useRef(openSession);
  const announceSignInTerminalRef = useRef(announceSignInTerminal);
  const seedOnRevealRef = useRef(seedOnReveal);
  const launchAgentForPaneRef = useRef(launchAgentForPane);
  const dispatchAskAiRef = useRef(dispatchAskAi);
  const revealForReuseRef = useRef(revealForReuse);
  const launchPreferredSessionRef = useRef(launchPreferredSession);
  const launchSelectedNewTabRef = useRef(launchSelectedNewTab);
  const openRequestedChatRef = useRef(openRequestedChat);
  const selectHistoryThreadRef = useRef(selectHistoryThread);
  const preferredSessionKindRef = useRef(preferredSessionSelection.kind);

  function closeSession(id: string) {
    const current = sessionsRef.current;
    const index = current.findIndex((session) => session.id === id);
    if (index === -1) return;
    noteUserArrangement();
    const session = current[index];
    notifySignInExitOnce(session);
    const isLast = current.length === 1;
    pendingActiveKeyRef.current = null;
    const pair = splitPairRef.current;
    const splitPartner =
      pair !== null && splitPairHas(pair, id)
        ? current.find((s) => s.id === otherInSplitPair(pair, id))
        : undefined;
    if (pair !== null && splitPairHas(pair, id)) setSplitPair(null);
    if (id === activeSessionIdRef.current) {
      const neighbor = splitPartner ?? current[index - 1] ?? current[index + 1];
      const neighborId = neighbor?.id ?? '';
      setActiveSessionId(neighborId);
      if (neighbor != null) queueMicrotask(() => focusSession(neighbor));
    }
    if (session.kind === 'thread') {
      dropFirstMessage(session.threadId);
      getAgentThreadClient().closeThread(session.threadId);
    } else {
      setSessions(current.filter((s) => s.id !== id));
    }
    if (isLast) {
      onVisibleChange(false, 'session-close');
      onRequestEditorFocus();
    }
  }
  function openSplitOffer(offer: SplitOffer): boolean {
    const current = sessionsRef.current;
    const openThread = (candidate: string) =>
      current.find((s) => s.id === candidate && s.kind === 'thread');
    const { first, second } = offer.pair;
    const firstShown = openThread(first);
    const secondShown = openThread(second);
    if (first === second || firstShown === undefined || secondShown === undefined) return false;
    const target = offer.focus === 'first' ? firstShown : secondShown;
    noteUserArrangement();
    pendingActiveKeyRef.current = null;
    setSplitPair(offer.pair);
    setActiveSessionId(target.id);
    queueMicrotask(() => focusSession(target));
    return true;
  }
  function closeSplitPane(id: string) {
    const pair = splitPairRef.current;
    if (pair === null || !splitPairHas(pair, id)) return;
    const active = activeSessionIdRef.current;
    const remaining = id === active ? otherInSplitPair(pair, id) : active;
    setSplitPair(null);
    if (remaining !== active) setActiveSessionId(remaining);
    const session = sessionsRef.current.find((s) => s.id === remaining);
    if (session != null) queueMicrotask(() => focusSession(session));
  }
  function focusSplitPane(id: string) {
    const pair = splitPairRef.current;
    if (id === activeSessionIdRef.current || pair === null || !splitPairHas(pair, id)) return;
    setActiveSessionId(id);
  }
  const closeActiveRef = useRef(() => {});
  const signInExitNotifiedRef = useRef(new Set<string>());
  function announceSignInTerminal(threadId: string) {
    const name = threadInfoById.get(threadId)?.agent.name;
    const agentName = name === undefined ? undefined : agentDisplayName(name);
    dockAnnouncementsRef.current?.announce([
      agentName === undefined
        ? t`Opened a terminal to sign in`
        : t`Opened a terminal to sign in to ${agentName}`,
    ]);
  }
  function notifySignInExitOnce(session: (typeof sessionsRef.current)[number] | undefined) {
    if (session == null || session.kind !== 'terminal') return;
    const threadId = signInThreadIdOf(session);
    if (threadId === undefined || signInExitNotifiedRef.current.has(session.id)) return;
    signInExitNotifiedRef.current.add(session.id);
    const ptyId = ptyIdBySessionRef.current.get(session.id);
    if (ptyId !== undefined) signInThreadByPtyId.delete(ptyId);
    if (session.adoptPtyId !== null) signInThreadByPtyId.delete(session.adoptPtyId);
    notifySignInTerminalExited(threadId);
  }
  const [switchingThreads, setSwitchingThreads] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    persistSuppressedRef.current = dockPersistSuppressed;
    openSessionRef.current = openSession;
    seedOnRevealRef.current = seedOnReveal;
    launchAgentForPaneRef.current = launchAgentForPane;
    configureAgentsRef.current = configureAgents;
    dispatchAskAiRef.current = dispatchAskAi;
    revealForReuseRef.current = revealForReuse;
    launchPreferredSessionRef.current = launchPreferredSession;
    launchSelectedNewTabRef.current = launchSelectedNewTab;
    openRequestedChatRef.current = openRequestedChat;
    selectHistoryThreadRef.current = selectHistoryThread;
    preferredSessionKindRef.current = preferredSessionSelection.kind;
    noteUserArrangementRef.current = noteUserArrangement;
    moveActiveSessionRef.current = moveActiveSession;
    placeOfSessionRef.current = placeOfSession;
    announceSignInTerminalRef.current = announceSignInTerminal;
    activeSessionIdRef.current = activeSessionId;
    splitPairRef.current = splitPair;
    sessionsRef.current = sessions;
    if (sessions.length > 0) rosterPopulatedRef.current = true;
    closeActiveRef.current = () => {
      const active = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
      if (active?.kind === 'terminal') {
        closeSession(active.id);
        return;
      }
      const lastTerminal = [...sessionsRef.current].reverse().find((s) => s.kind === 'terminal');
      if (lastTerminal != null) closeSession(lastTerminal.id);
    };
  });

  useEffect(() => {
    if (sessions.length === 0) return;
    pendingAgentLaunchRequestRef.current = null;
    retryAgentLaunchRequestRef.current = null;
    retryFocusRequestedRef.current = false;
    setEmptyAgentLaunchState('idle');
  }, [sessions.length]);

  const initialRosterThreadIds = useInitialRosterThreadIds();

  useEffect(() => {
    if (!hostThreads || !persistsOrder) return;
    if (!rehydrationSettled || initialRosterThreadIds === null) return;
    if (savedChatsRestoredRef.current) return;
    savedChatsRestoredRef.current = true;
    const archivedThreadIds = new Set(
      agentThreads.filter((info) => info.archived === true).map((info) => info.threadId),
    );
    const waitingSplit = pendingSplitRef.current;
    if (waitingSplit !== null) {
      const known = new Set(agentThreads.map((info) => info.threadId));
      if (!known.has(waitingSplit.first) || !known.has(waitingSplit.second))
        pendingSplitRef.current = null;
    }
    const restoring = reloadOrderRef.current.filter((key) => archivedThreadIds.has(key));
    const savedActiveKey = savedActiveKeyRef.current;
    const listed =
      savedActiveKey !== null && agentThreads.some((info) => info.threadId === savedActiveKey);
    if (
      savedActiveKey !== null &&
      listed &&
      pendingActiveKeyRef.current === null &&
      !userArrangedRef.current &&
      engagedSessionIdRef.current === null
    )
      pendingActiveKeyRef.current = savedActiveKey;
    if (restoring.length === 0) return;
    awaitingRestoredChatsRef.current = true;
    for (const threadId of restoring) {
      reopeningThreadIdsRef.current.add(threadId);
      getAgentThreadClient().openArchivedThread(threadId);
    }
  }, [hostThreads, persistsOrder, rehydrationSettled, initialRosterThreadIds, agentThreads]);

  useLayoutEffect(() => {
    awaitingRestoredChatsRef.current = false;
  });

  useEffect(() => {
    if (!persistsOrder) return;
    if (!rehydrationSettled) return;
    if (persistSuppressedRef.current()) return;
    if (
      hostThreads &&
      sessions.length === 0 &&
      !rosterPopulatedRef.current &&
      (initialRosterThreadIds === null ||
        initialRosterThreadIds.size > 0 ||
        awaitingRestoredChatsRef.current)
    ) {
      writeAgentsPanelLevel(bridge, persistedPanelLevel);
      return;
    }
    if (hostThreads && pendingSplitRef.current !== null && !userArrangedRef.current) {
      writeAgentsPanelLevel(bridge, persistedPanelLevel);
      return;
    }
    const ptyMap = ptyIdBySessionRef.current;
    const order = sessions
      .map((session) => computePersistKey(session, ptyMap))
      .filter((key): key is string => key != null);
    const active = sessions.find((s) => s.id === activeSessionId);
    const activeKey = active != null ? computePersistKey(active, ptyMap) : null;
    const snapshot = buildTerminalRestartSnapshot(sessions, activeSessionId);
    if (hostThreads) {
      const split = splitPair === null ? undefined : splitOfSessions(splitPair, sessions);
      writeDockSessionOrder(
        bridge,
        'agents',
        { order, activeKey, ...(split === undefined ? {} : { split }) },
        snapshot,
      );
      writeAgentsPanelLevel(bridge, persistedPanelLevel);
    } else {
      writeDockSessionOrder(bridge, 'terminal', { order, activeKey }, snapshot);
    }
  }, [
    sessions,
    activeSessionId,
    splitPair,
    persistsOrder,
    bridge,
    rehydrationSettled,
    persistedPanelLevel,
    hostThreads,
    initialRosterThreadIds,
  ]);

  useEffect(() => {
    if (!hostThreads) return;
    const openIds = new Set(openThreadTabs.map((info) => info.threadId));
    const current = sessionsRef.current;
    const knownThreadIds = new Set(
      current
        .filter((s): s is ThreadSessionDescriptor => s.kind === 'thread')
        .map((s) => s.threadId),
    );
    const additions: ThreadSessionDescriptor[] = [];
    for (const info of openThreadTabs) {
      if (knownThreadIds.has(info.threadId)) continue;
      sessionCounterRef.current += 1;
      additions.push({
        kind: 'thread',
        id: info.threadId,
        threadId: info.threadId,
        ordinal: sessionCounterRef.current,
      });
    }
    const removedAny = current.some((s) => s.kind === 'thread' && !openIds.has(s.threadId));
    if (additions.length === 0 && !removedAny) return;
    setSessions((prev) => {
      const kept = prev.filter((s) => s.kind !== 'thread' || openIds.has(s.threadId));
      const keptThreadIds = new Set(
        kept
          .filter((s): s is ThreadSessionDescriptor => s.kind === 'thread')
          .map((s) => s.threadId),
      );
      const fresh = additions.filter((a) => !keptThreadIds.has(a.threadId));
      const ptyMap = ptyIdBySessionRef.current;
      const next =
        fresh.length > 0
          ? placeSessionAdditions(kept, fresh, reloadOrderRef.current, (s) =>
              computePersistKey(s, ptyMap),
            )
          : kept;
      if (next.length === prev.length && next.every((s, i) => s === prev[i])) return prev;
      return next;
    });
  }, [openThreadTabs, hostThreads]);

  const prevOpenThreadIdsRef = useRef<readonly string[]>([]);
  const stopNewChatFocusRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!hostThreads) return;
    const ids = openThreadTabs.map((info) => info.threadId);
    const previous = prevOpenThreadIdsRef.current;
    prevOpenThreadIdsRef.current = ids;
    const reopened = new Set(
      ids.filter((id) => !previous.includes(id) && reopeningThreadIdsRef.current.delete(id)),
    );
    if (pendingActiveKeyRef.current != null) return;
    const requested = requestedThreadIdRef.current;
    const added = openThreadTabs
      .filter(
        (info) =>
          !previous.includes(info.threadId) &&
          (!reopened.has(info.threadId) || info.threadId === requested) &&
          (info.commentThreadId === undefined || info.threadId === requested),
      )
      .map((info) => info.threadId);
    const waitingSplit = pendingSplitRef.current;
    const opened =
      waitingSplit === null
        ? added
        : added.filter((id) => id !== waitingSplit.first && id !== waitingSplit.second);
    const newest = requested !== null && opened.includes(requested) ? requested : opened.at(-1);
    if (newest === requested) requestedThreadIdRef.current = null;
    if (newest != null) {
      setActiveSessionId(newest);
      const newChatFocus =
        newChatFocusRef.current?.threadId === newest ? newChatFocusRef.current : null;
      if (newChatFocus !== null) newChatFocusRef.current = null;
      if (newChatFocus !== null && attachedHostEl != null) {
        const landing = revealFocusRef.current?.finishForNewChat?.(newChatFocus);
        revealFocusRef.current = null;
        stopNewChatFocusRef.current?.();
        stopNewChatFocusRef.current =
          landing === null ? null : focusNewChatOnceMounted(newChatFocus, attachedHostEl, landing);
      } else if (revealFocusRef.current != null) {
        revealFocusRef.current.pendingThreadId = newest;
      } else {
        queueMicrotask(() => focusThreadSession(newest));
      }
    }
  }, [openThreadTabs, hostThreads, attachedHostEl]);

  useEffect(() => () => stopNewChatFocusRef.current?.(), []);

  const liveThreadIds = openThreadTabs
    .filter((info) => info.archived !== true && info.commentThreadId === undefined)
    .map((info) => info.threadId);
  const prevLiveThreadIdsRef = useRef<readonly string[]>(
    initialRosterThreadIds === null ? liveThreadIds : [...initialRosterThreadIds],
  );
  const initialRosterWasUnknownRef = useRef(initialRosterThreadIds === null);
  useEffect(() => {
    if (!hostThreads) return;
    if (!agentsVisibilityRestoreSettled) return;
    const previous = prevLiveThreadIdsRef.current;
    prevLiveThreadIdsRef.current = liveThreadIds;
    const rosterWasUnknown = initialRosterWasUnknownRef.current;
    const rosterIsKnown = initialRosterThreadIds !== null;
    initialRosterWasUnknownRef.current = !rosterIsKnown;
    const added =
      rosterWasUnknown && rosterIsKnown
        ? liveThreadIds.filter((id) => !initialRosterThreadIds.has(id))
        : liveThreadIds.filter((id) => !previous.includes(id));
    if (added.length === 0) return;
    const seededLaunch = seededThreadLaunchRef.current;
    const seededThreadId = added.find((id) => {
      if (id === seededThreadIdRef.current) return true;
      if (
        seededLaunch === null ||
        seededLaunch.connectionGeneration !== getAgentThreadClient().getConnectionGeneration()
      )
        return false;
      const info = openThreadTabs.find((thread) => thread.threadId === id);
      return (
        initialRosterThreadIds?.has(id) !== true &&
        info !== undefined &&
        chatAgentKey(info.agent) === seededLaunch.agentKey
      );
    });
    if (seededThreadId !== undefined) {
      seededThreadIdRef.current = seededThreadId;
      seededThreadLaunchRef.current = null;
    }
    if (visible) return;
    const newArrival = added.filter((id) => id !== seededThreadId);
    if (newArrival.length === 0) return;
    const absorbsReloadSnapshot = newArrival.every(
      (id) => initialRosterThreadIds?.has(id) === true,
    );
    if (!absorbsReloadSnapshot) onVisibleChange(true);
  }, [
    liveThreadIds,
    openThreadTabs,
    hostThreads,
    agentsVisibilityRestoreSettled,
    visible,
    initialRosterThreadIds,
    onVisibleChange,
  ]);

  const handOffRestoredFocus = useEffectEvent((targetId: string) => {
    if (!hostThreads || attachedHostEl === null) return;
    const revealFocus = revealFocusRef.current;
    if (revealFocus !== null) revealFocus.pendingThreadId = targetId;
    const focused = sessionHoldingFocus(attachedHostEl);
    if (focused === null || focused === targetId) return;
    stopRestoredFocusRef.current?.();
    stopRestoredFocusRef.current = focusNewChatOnceMounted(
      { threadId: targetId, launchFocus: document.activeElement },
      attachedHostEl,
    );
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: rehydrationSettled is dep-only, so a saved chat that was already open when the read settled is selected then, not at a later change.
  useEffect(() => {
    const pending = pendingActiveKeyRef.current;
    if (pending != null) {
      const ptyMap = ptyIdBySessionRef.current;
      const match = sessions.find((s) => computePersistKey(s, ptyMap) === pending);
      if (match != null) {
        pendingActiveKeyRef.current = null;
        handOffRestoredFocus(match.id);
        setActiveSessionId(match.id);
        return;
      }
      if (sessions.some((s) => s.id === activeSessionId)) return;
    }
    if (activeSessionId !== '' && sessions.some((s) => s.id === activeSessionId)) return;
    if (sessions.length === 0) {
      if (activeSessionId !== '') setActiveSessionId('');
      return;
    }
    setActiveSessionId(sessions[sessions.length - 1].id);
  }, [sessions, activeSessionId, rehydrationSettled]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: rehydrationSettled is dep-only, so a pair read after its chats arrived is applied when the read settles.
  useEffect(() => {
    const pending = pendingSplitRef.current;
    if (pending === null) return;
    if (userArrangedRef.current) {
      pendingSplitRef.current = null;
      return;
    }
    const pair = splitOfThreads(pending, sessions);
    if (pair === null) return;
    const savedFocus = savedActiveKeyRef.current;
    const focusId =
      savedFocus === pending.first
        ? pair.first
        : savedFocus === pending.second
          ? pair.second
          : splitPairHas(pair, activeSessionId)
            ? activeSessionId
            : pair.second;
    pendingSplitRef.current = null;
    if (pendingActiveKeyRef.current === savedFocus) pendingActiveKeyRef.current = null;
    setSplitPair(pair);
    handOffRestoredFocus(focusId);
    if (focusId !== activeSessionId) setActiveSessionId(focusId);
  }, [sessions, activeSessionId, rehydrationSettled]);

  useEffect(() => () => stopRestoredFocusRef.current?.(), []);

  useEffect(() => {
    if (attachedHostEl === null || !hostThreads) return;
    let tabbing = false;
    let tabbingEnd: number | null = null;
    const engage = (event: Event) => {
      const pane =
        event.target instanceof Element
          ? event.target.closest<HTMLElement>('[role="tabpanel"][data-session-id]')
          : null;
      const sessionId = pane?.dataset.sessionId;
      if (pane == null || sessionId === undefined || !attachedHostEl.contains(pane)) return;
      engagedSessionIdRef.current = sessionId;
      pendingActiveKeyRef.current = null;
      const engaged = sessionsRef.current.find((s) => s.id === sessionId);
      const key =
        engaged === undefined ? null : computePersistKey(engaged, ptyIdBySessionRef.current);
      const split = pendingSplitRef.current;
      if (split !== null && key != null && (split.first === key || split.second === key))
        savedActiveKeyRef.current = key;
      else pendingSplitRef.current = null;
    };
    const engageByKey = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' && !MODIFIER_KEYS.has(event.key)) engage(event);
    };
    const noteTab = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      tabbing = true;
      if (tabbingEnd !== null) window.clearTimeout(tabbingEnd);
      tabbingEnd = window.setTimeout(() => {
        tabbing = false;
        tabbingEnd = null;
      }, 0);
    };
    const engageByTab = (event: FocusEvent) => {
      if (tabbing) engage(event);
    };
    attachedHostEl.addEventListener('pointerdown', engage, true);
    attachedHostEl.addEventListener('keydown', engageByKey, true);
    attachedHostEl.addEventListener('beforeinput', engage, true);
    attachedHostEl.addEventListener('focusin', engageByTab, true);
    document.addEventListener('keydown', noteTab, true);
    return () => {
      attachedHostEl.removeEventListener('pointerdown', engage, true);
      attachedHostEl.removeEventListener('keydown', engageByKey, true);
      attachedHostEl.removeEventListener('beforeinput', engage, true);
      attachedHostEl.removeEventListener('focusin', engageByTab, true);
      document.removeEventListener('keydown', noteTab, true);
      if (tabbingEnd !== null) window.clearTimeout(tabbingEnd);
    };
  }, [attachedHostEl, hostThreads]);

  useEffect(() => {
    if (!rehydrationSettled) return;

    if (launch != null && launch.nonce !== lastHandledLaunchNonceRef.current) {
      lastHandledLaunchNonceRef.current = launch.nonce;
      openSessionRef.current(launch, null, 'user');
      terminalLaunchBeforeSeedRef.current = sessionsRef.current;
      if (launch.signInThreadId !== undefined)
        announceSignInTerminalRef.current(launch.signInThreadId);
      return;
    }
    if (commandLaunch != null && commandLaunch.nonce !== lastHandledCommandNonceRef.current) {
      lastHandledCommandNonceRef.current = commandLaunch.nonce;
      openSessionRef.current(null, commandLaunch.id, 'user');
      terminalLaunchBeforeSeedRef.current = sessionsRef.current;
    }
    if (preferredLaunchesBeforeRestoreRef.current > 0) {
      while (preferredLaunchesBeforeRestoreRef.current > 0) {
        preferredLaunchesBeforeRestoreRef.current -= 1;
        launchSelectedNewTabRef.current();
      }
      terminalLaunchBeforeSeedRef.current = sessionsRef.current;
    }
  });

  const receiveSelectedShortcut = useEffectEvent((selection: SelectedTerminalShortcut) =>
    dispatchAskAiRef.current({ ...selection, newTab: true, submit: false }, 'startup'),
  );

  useEffect(() => {
    if (selectedShortcut === undefined || !terminalAvailable || !rehydrationSettled) return;
    return selectedShortcut.subscribe('terminal', (selection) =>
      receiveSelectedShortcut(selection),
    );
  }, [selectedShortcut, terminalAvailable, rehydrationSettled]);

  useEffect(() => {
    if (!rehydrationSettled) return;
    const wasVisible = prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (terminalLaunchBeforeSeedRef.current === sessionsRef.current) {
      seedOwedRef.current = false;
      return;
    }
    terminalLaunchBeforeSeedRef.current = null;

    const threadLaunchPending = hostThreads && waitingThreadLaunch !== null;
    const threadTabsOpen = openThreadTabs.length > 0 || awaitingRestoredChatsRef.current;
    const restoredVisibility =
      hostTerminals && terminalRestoreRevealNonce !== consumedRestoreRevealNonceRef.current;
    if (restoredVisibility) consumedRestoreRevealNonceRef.current = terminalRestoreRevealNonce;
    if (
      visible &&
      !wasVisible &&
      sessions.length === 0 &&
      !threadLaunchPending &&
      !(hostThreads && hasInflightThreadLaunch())
    ) {
      if (restoredVisibility && !restoreAbandonedRef.current) return;
      if (hostThreads) {
        if (initialRosterThreadIds === null) return;
        initialVisibleSeedAttemptedRef.current = true;
        if (threadTabsOpen) {
          seedOwedRef.current = false;
          return;
        }
      }
      seedOwedRef.current = !seedOnRevealRef.current();
      return;
    }
    if (
      hostThreads &&
      visible &&
      wasVisible &&
      !initialVisibleSeedAttemptedRef.current &&
      initialRosterThreadIds !== null
    ) {
      initialVisibleSeedAttemptedRef.current = true;
      if (
        !threadTabsOpen &&
        sessions.length === 0 &&
        !threadLaunchPending &&
        !hasInflightThreadLaunch()
      ) {
        seedOwedRef.current = !seedOnRevealRef.current();
      }
      return;
    }
    if (!seedOwedRef.current) return;
    if (!visible || sessions.length > 0 || threadLaunchPending || (hostThreads && threadTabsOpen)) {
      seedOwedRef.current = false;
      return;
    }
    if (hostThreads && effectiveDefaultAgent === null) return;
    if (seedOnRevealRef.current()) seedOwedRef.current = false;
  }, [
    visible,
    waitingThreadLaunch,
    sessions.length,
    rehydrationSettled,
    hostThreads,
    effectiveDefaultAgent,
    initialRosterThreadIds,
    openThreadTabs.length,
    hostTerminals,
    terminalRestoreRevealNonce,
  ]);

  useEffect(() => {
    if (!hostThreads || chatLaunches === null) return;
    return chatLaunches.serve({
      launch: ({ clickedAt, onCreated: _onCreated, ...request }, onSettled) => {
        seedOwedRef.current = false;
        void launchAgentForPaneRef.current({ ...request, onSettled }, 'user', undefined, clickedAt);
      },
      openAgentSettings: () => configureAgentsRef.current?.(),
    });
  }, [chatLaunches, hostThreads]);

  useEffect(() => {
    if (!hostTerminals) return;
    if (typeof bridge?.terminal?.list !== 'function') return;
    if (rehydratedRef.current) return;
    rehydratedRef.current = true;
    let cancelled = false;
    let abandoned = false;
    let settled = false;
    const settle = () => {
      settled = true;
      if (!cancelled) setRehydrationSettled(true);
    };
    const restoreDeadline = window.setTimeout(() => {
      abandoned = true;
      console.warn(
        `[terminal] dock restore exceeded its ${RESTORE_SETTLE_TIMEOUT_MS}ms bound; cold-starting instead of waiting`,
      );
      restoreAbandonedRef.current = true;
      restoreUnreadRef.current = true;
      seedOwedRef.current = true;
      settle();
    }, RESTORE_SETTLE_TIMEOUT_MS);
    const finish = () => {
      window.clearTimeout(restoreDeadline);
      if (!abandoned) settle();
    };
    void (async () => {
      try {
        const {
          sessionOrder: persisted,
          terminalSnapshot: restartSnapshot,
          failed: restoreReadFailed,
        } = await readDockRestoreState(bridge, persistSurface);
        if (cancelled || abandoned) return;
        if (restoreReadFailed) restoreUnreadRef.current = true;
        if (persisted != null) {
          reloadOrderRef.current = persisted.order;
          pendingActiveKeyRef.current = persisted.activeKey;
        }
        let survivors: readonly OkPtyListEntry[] | null = null;
        try {
          survivors = (await bridge.terminal.list()) ?? [];
        } catch (err) {
          restoreUnreadRef.current = true;
          console.error(
            `[terminal] reload session list() failed; the surviving shells are unknown: ${String(err)}`,
          );
        }
        if (cancelled) return;
        if (abandoned) {
          const stranded = (survivors ?? []).map((entry) => entry.ptyId);
          if (stranded.length > 0) {
            console.warn(
              `[terminal] dock restore was abandoned before list() resolved; these PTYs stay running unadopted: ${stranded.join(', ')}`,
            );
          }
          return;
        }
        if (survivors != null && survivors.length > 0) {
          const order = reloadOrderRef.current;
          const rankOf = (ptyId: string) => {
            const i = order.indexOf(ptyId);
            return i === -1 ? Number.POSITIVE_INFINITY : i;
          };
          const recovered: TerminalSessionDescriptor[] = survivors
            .map((entry, index) => ({
              kind: 'terminal' as const,
              commandId: null,
              id: makeSessionId(index + 1),
              launch: null,
              title: null,
              customLabel: entry.customLabel ?? null,
              ordinal: entry.ordinal ?? index + 1,
              adoptPtyId: entry.ptyId,
              adoptFolder: entry.folder,
              startFolder: entry.cwd ?? null,
              restartLaunch: entry.launch ?? null,
              rerunOffered: entry.rerunOffered === true,
            }))
            .sort((a, b) => {
              const ra = rankOf(a.adoptPtyId);
              const rb = rankOf(b.adoptPtyId);
              return ra === rb ? 0 : ra - rb;
            });
          sessionCounterRef.current = Math.max(
            recovered.length,
            ...recovered.map((r) => r.ordinal),
          );
          setSessions(recovered);
        } else if (
          survivors != null &&
          restartSnapshot != null &&
          restartSnapshot.tabs.length > 0
        ) {
          const recovered = restartSnapshot.tabs.map((entry, index) => {
            const restartLaunch = entry.launch ?? null;
            return {
              kind: 'terminal' as const,
              commandId: null,
              id: makeSessionId(index + 1),
              launch: null,
              title: null,
              customLabel: entry.customLabel,
              ordinal: entry.ordinal,
              adoptPtyId: null,
              adoptFolder: null,
              startFolder: entry.cwd ?? null,
              restartLaunch,
              rerunOffered: restartLaunch !== null,
            };
          });
          sessionCounterRef.current = Math.max(
            recovered.length,
            ...recovered.map((r) => r.ordinal),
          );
          pendingActiveKeyRef.current = null;
          setSessions(recovered);
          const active = recovered.find(
            (session) => session.ordinal === restartSnapshot?.activeOrdinal,
          );
          if (active != null) setActiveSessionId(active.id);
        } else if (survivors != null) {
          restoreAbandonedRef.current = true;
          seedOwedRef.current = true;
        }
        window.setTimeout(() => {
          if (!cancelled) pendingActiveKeyRef.current = null;
        }, 9_000);
        finish();
      } catch (err) {
        restoreUnreadRef.current = true;
        restoreAbandonedRef.current = true;
        seedOwedRef.current = true;
        console.error(
          `[terminal] dock rehydration failed; cold-starting: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`,
        );
        finish();
      }
    })();
    return () => {
      if (settled) return;
      cancelled = true;
      abandoned = true;
      window.clearTimeout(restoreDeadline);
      rehydratedRef.current = false;
      restoreAbandonedRef.current = false;
      restoreUnreadRef.current = false;
      userArrangedRef.current = false;
      seedOwedRef.current = false;
      persistDeclineLoggedRef.current = false;
    };
  }, [bridge, hostTerminals, persistSurface]);

  useEffect(() => {
    if (canRehydrate || !persistsOrder || dockOrderRestoreHold) return;
    if (typeof bridge?.terminal?.getDockState !== 'function') return;
    let cancelled = false;
    let abandoned = false;
    const settle = () => {
      if (!cancelled) setRehydrationSettled(true);
    };
    const restoreDeadline = window.setTimeout(() => {
      abandoned = true;
      console.warn(
        `[agents] dock order restore exceeded its ${RESTORE_SETTLE_TIMEOUT_MS}ms bound; the saved tab set is left untouched`,
      );
      restoreUnreadRef.current = true;
      settle();
    }, RESTORE_SETTLE_TIMEOUT_MS);
    void readDockRestoreState(bridge, persistSurface)
      .then(({ sessionOrder: persisted, failed: restoreReadFailed }) => {
        if (cancelled || abandoned) return;
        if (restoreReadFailed) restoreUnreadRef.current = true;
        if (persisted != null) {
          reloadOrderRef.current = persisted.order;
          savedActiveKeyRef.current = persisted.activeKey;
          const activationTookOver =
            pendingActiveKeyRef.current !== null || userArrangedRef.current;
          if (!activationTookOver) {
            const engaged = sessionsRef.current.find((s) => s.id === engagedSessionIdRef.current);
            const inUse =
              engaged === undefined ? null : computePersistKey(engaged, ptyIdBySessionRef.current);
            const split = persisted.split ?? null;
            if (inUse === null) {
              pendingActiveKeyRef.current = persisted.activeKey;
              pendingSplitRef.current = split;
            } else {
              savedActiveKeyRef.current = inUse;
              if (split !== null && (split.first === inUse || split.second === inUse))
                pendingSplitRef.current = split;
            }
          }
        }
      })
      .finally(() => {
        window.clearTimeout(restoreDeadline);
        settle();
      });
    return () => {
      cancelled = true;
      window.clearTimeout(restoreDeadline);
      restoreUnreadRef.current = false;
      userArrangedRef.current = false;
      engagedSessionIdRef.current = null;
      persistDeclineLoggedRef.current = false;
    };
  }, [bridge, canRehydrate, persistsOrder, persistSurface, dockOrderRestoreHold]);

  useEffect(() => {
    if (canRehydrate) return;
    const timer = window.setTimeout(() => {
      pendingActiveKeyRef.current = null;
    }, 9_000);
    return () => window.clearTimeout(timer);
  }, [canRehydrate]);

  useEffect(() => {
    if (!terminalAvailable && !hostThreads) return;
    return subscribeToActiveTerminalInput((detail) => {
      void dispatchAskAiRef.current(detail);
    });
  }, [terminalAvailable, hostThreads]);

  useEffect(() => {
    if (selectedShortcut === undefined || !hostThreads) return;
    return selectedShortcut.subscribe('agents', (selection) => receiveSelectedShortcut(selection));
  }, [selectedShortcut, hostThreads]);

  useEffect(() => {
    const unsubscribe = subscribeToPreferredSessionRequests(
      () => launchPreferredSessionRef.current(),
      window,
      () => {
        if (isWindow) return true;
        return (
          LAUNCHER_KIND_PANE[preferredSessionKindRef.current] ===
          (hostThreads ? 'agents' : 'terminal')
        );
      },
    );
    onPreferredSessionHostReady?.();
    return unsubscribe;
  }, [hostThreads, isWindow, onPreferredSessionHostReady]);

  useEffect(() => {
    if (!hostThreads || chatHost === null) return;
    return subscribeToOpenAgentChatRequests(
      (chatId) => openRequestedChatRef.current(chatId),
      chatHost,
    );
  }, [hostThreads, chatHost]);

  useEffect(() => {
    if (!hostTerminals) return;
    return subscribeLocalMenuAction(TERMINAL_HOST_MENU_ACTIONS, (action) => {
      if (action === 'new-terminal') {
        if (terminalAvailable) openSessionRef.current(null, null, 'user');
      } else if (action === 'kill-terminal') closeActiveRef.current();
      else if (action === 'close-active-tab-or-window' && isWindow) closeActiveRef.current();
    });
  }, [isWindow, hostTerminals, terminalAvailable]);

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!matchesPrimaryModifier(event, shortcutPlatform) || event.altKey || event.shiftKey)
        return;
      if (!/^[1-9]$/.test(event.key)) return;
      if (!chordTargetsHost(hostEl, isWindow)) return;
      if (isOverlayLayerOpen()) return;
      const target = sessionsRef.current[Number(event.key) - 1];
      if (target == null) {
        if (hostThreads) event.preventDefault();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (target.id !== activeSessionIdRef.current) noteUserArrangementRef.current();
      setActiveSessionId(target.id);
      queueMicrotask(() => focusSession(target));
    }
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [hostEl, hostThreads, isWindow, shortcutPlatform]);

  useEffect(() => {
    if (!hostTerminals || hostEl == null) return;
    const host = hostEl;
    function onKeyDown(event: KeyboardEvent) {
      if (!matchesKeyboardShortcut(event, 'move-terminal-focus')) return;
      if (!focusInsideHost(host) || isOverlayLayerOpen()) return;
      const active = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
      if (active?.kind !== 'terminal') return;
      const terminalInput = host.querySelector<HTMLElement>(
        terminalSessionFocusSelector(active.id),
      );
      const leavingTerminal = document.activeElement === terminalInput;
      if (!leavingTerminal && !event.shiftKey && hasActiveNotices()) return;
      const target = leavingTerminal
        ? (terminalSessionControl(active.id, host) ?? threadTabFocusElement(active.id, host))
        : terminalInput;
      if (target == null) return;
      event.preventDefault();
      event.stopPropagation();
      target.focus();
    }
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [hostEl, hostTerminals]);

  useEffect(() => {
    let reorderAnnounceTimer: number | null = null;
    function onKeyDown(event: KeyboardEvent) {
      if (!matchesPrimaryModifier(event, shortcutPlatform) || !event.shiftKey || event.altKey) {
        return;
      }
      const direction = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
      if (direction === 0) return;
      if (!chordTargetsHost(hostEl, isWindow)) return;
      if (isOverlayLayerOpen()) return;
      if (dragActiveRef.current) return;
      const target = event.target as HTMLElement | null;
      if (target?.tagName === 'INPUT' || target?.isContentEditable) return;
      const movedId = moveActiveSessionRef.current(direction);
      if (movedId == null) return;
      event.preventDefault();
      event.stopPropagation();
      const activeId = activeSessionIdRef.current;
      const active = sessionsRef.current.find((s) => s.id === activeId);
      if (active != null) queueMicrotask(() => focusSession(active));
      if (reorderAnnounceTimer !== null) window.clearTimeout(reorderAnnounceTimer);
      reorderAnnounceTimer = window.setTimeout(() => {
        reorderAnnounceTimer = null;
        const place = placeOfSessionRef.current(movedId);
        if (place === null) return;
        dockAnnouncementsRef.current?.announce([
          t`Moved ${place.label} to position ${place.position} of ${place.total}`,
        ]);
      }, REORDER_QUIET_MS);
    }
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => {
      window.removeEventListener('keydown', onKeyDown, { capture: true });
      if (reorderAnnounceTimer !== null) window.clearTimeout(reorderAnnounceTimer);
    };
  }, [hostEl, isWindow, shortcutPlatform, t]);

  useEffect(() => {
    if (!hostTerminals) return;
    const terminalLive = sessions.some((s) => s.kind === 'terminal');
    setViewMenuState({ terminalLive });
    bridge?.editor.notifyViewMenuStateChanged({ terminalLive });
  }, [bridge, sessions, hostTerminals]);

  const focusInsideHostRef = useRef(false);
  useEffect(() => {
    if (hostEl == null) return;
    const syncFocusSnapshot = () => {
      focusInsideHostRef.current = focusInsideHost(hostEl);
    };
    document.addEventListener('focusin', syncFocusSnapshot, true);
    syncFocusSnapshot();
    return () => document.removeEventListener('focusin', syncFocusSnapshot, true);
  }, [hostEl]);
  useLayoutEffect(() => {
    if (isShowing || visible) return;
    if (!focusInsideHostRef.current) return;
    focusInsideHostRef.current = false;
    onRequestEditorFocus();
  }, [isShowing, visible, onRequestEditorFocus]);

  useEffect(() => {
    const revealFocus = revealFocusRef.current;
    if (!isShowing || attachedHostEl == null || revealFocus === null) return;
    const focusOrigin = document.activeElement;
    const focusRevealRequested = revealFocusRequestedRef.current;
    revealFocusRequestedRef.current = false;
    const focusOriginPane =
      focusOrigin instanceof HTMLElement
        ? focusOrigin.getAttribute('data-header-pane-button')
        : null;
    const focusOriginIsOtherPaneButton =
      !focusRevealRequested &&
      hostThreads &&
      focusRemainsUsable(focusOrigin) &&
      focusOriginPane !== null &&
      focusOriginPane !== 'agents';
    const focusOriginIsOutsideEditor =
      !focusRevealRequested &&
      hostThreads &&
      !attachedHostEl.contains(focusOrigin) &&
      isEditableShortcutTarget(focusOrigin) &&
      focusRemainsUsable(focusOrigin);
    const preserveFocusOrigin = focusOriginIsOtherPaneButton || focusOriginIsOutsideEditor;
    if (!focusRevealRequested && revealFocusHoldRef.current && focusRemainsUsable(focusOrigin)) {
      revealFocusRef.current = null;
      return;
    }
    const initialTargetId = revealFocus.pendingThreadId ?? activeSessionIdRef.current;
    const initialActive = sessionsRef.current.find((s) => s.id === initialTargetId);
    const initialFallback =
      initialActive == null ? null : fallbackSessionFocusElement(initialActive);
    if (!focusRevealRequested && initialFallback !== null && focusOrigin === initialFallback) {
      revealFocusRef.current = null;
      return;
    }
    let landed = preserveFocusOrigin;
    let attemptedFallback: HTMLElement | null = null;
    let ownedFallback: HTMLElement | null = null;
    const ownsFallbackFocus = (fallback: HTMLElement | null) =>
      fallback !== null && fallback === ownedFallback && document.activeElement === fallback;
    const recordLanding = (event: FocusEvent) => {
      if (event.target === ownedFallback) return;
      ownedFallback = event.target === attemptedFallback ? attemptedFallback : null;
      if (ownedFallback !== null) landed = true;
    };
    const recordDeparture = (event: FocusEvent) => {
      if (
        event.target === ownedFallback &&
        (event.relatedTarget !== null || document.activeElement !== ownedFallback)
      ) {
        ownedFallback = null;
      }
    };
    const stopTrackingFallbackFocus = () => {
      document.removeEventListener('focusin', recordLanding, true);
      document.removeEventListener('blur', recordDeparture, true);
    };
    const focusRevealSession = (session: SessionDescriptor, fallback: HTMLElement | null) => {
      attemptedFallback = fallback;
      const preferred = focusSession(session);
      attemptedFallback = null;
      return preferred;
    };
    document.addEventListener('focusin', recordLanding, true);
    document.addEventListener('blur', recordDeparture, true);
    if (initialActive != null && !focusOriginIsOutsideEditor) {
      if (focusRevealSession(initialActive, initialFallback)) {
        revealFocusRef.current = null;
        stopTrackingFallbackFocus();
        return;
      }
    }
    const pendingNewChats = new Set(
      focusRevealRequested || !revealFocusHoldRef.current ? pendingNewChatRequestsRef.current : [],
    );
    const emptySurfaceLanding =
      hostThreads && initialActive == null && !preserveFocusOrigin
        ? (focusAvailableButton(emptyAgentActionButtonRef.current) ??
          focusAvailableButton(
            emptyAgentStateFallbackButton(attachedHostEl) ?? historyToggleRef.current,
          ))
        : null;
    let emptyLandingDeparted = false;
    const unwatchEmptyLanding =
      pendingNewChats.size > 0 &&
      emptySurfaceLanding !== null &&
      emptySurfaceLanding !== focusOrigin
        ? watchFocusDeparture(emptySurfaceLanding, () => {
            emptyLandingDeparted = true;
          })
        : undefined;
    let retryFrame: number | null = null;
    let stopFallbackFocus: (() => void) | undefined;
    const retryFocus = () => {
      retryFrame = null;
      if (revealFocusRef.current !== revealFocus) return;
      const targetId = revealFocus.pendingThreadId ?? activeSessionIdRef.current;
      const active = sessionsRef.current.find((s) => s.id === targetId);
      if (active == null) return;
      if (
        preserveFocusOrigin &&
        document.activeElement === focusOrigin &&
        focusRemainsUsable(focusOrigin)
      ) {
        revealFocus.pendingThreadId = active.id;
        landed = true;
        return;
      }
      const focused = document.activeElement;
      const fallback = fallbackSessionFocusElement(active);
      if (
        focused != null &&
        focused !== document.body &&
        (focused === fallback ? !ownsFallbackFocus(fallback) : focused !== focusOrigin) &&
        focused !== emptySurfaceLanding
      ) {
        landed = true;
        if (hostThreads && !attachedHostEl.contains(focused) && isEditableShortcutTarget(focused)) {
          return;
        }
        finishReveal();
        return;
      }
      landed = false;
      const preferred = focusRevealSession(active, fallback);
      landed = preferred || landed || ownsFallbackFocus(fallback);
      if (preferred) {
        finishReveal();
      }
    };
    const scheduleRetry = () => {
      if (revealFocusRef.current !== revealFocus || retryFrame !== null) return;
      retryFrame = window.requestAnimationFrame(retryFocus);
    };
    const observer = new MutationObserver(() => {
      retryFocus();
      if (!landed) scheduleRetry();
    });
    const finishReveal = () => {
      if (revealFocusRef.current === revealFocus) revealFocusRef.current = null;
      stopTrackingFallbackFocus();
      unwatchEmptyLanding?.();
      observer.disconnect();
      if (retryFrame != null) window.cancelAnimationFrame(retryFrame);
      retryFrame = null;
      window.clearTimeout(deadline);
    };
    revealFocus.finishForNewChat = (focus) => {
      const matchesEmptyLanding =
        unwatchEmptyLanding !== undefined &&
        focus.request !== undefined &&
        pendingNewChats.has(focus.request) &&
        (focusRevealRequested || focus.launchFocus === focusOrigin);
      finishReveal();
      if (!matchesEmptyLanding) return undefined;
      return emptyLandingDeparted ? null : emptySurfaceLanding;
    };
    const deadline = window.setTimeout(() => {
      const isCurrentReveal = revealFocusRef.current === revealFocus;
      finishReveal();
      if (!isCurrentReveal) return;
      const focusNowhere =
        document.activeElement == null || document.activeElement === document.body;
      const active = sessionsRef.current.find((s) => s.id === activeSessionIdRef.current);
      if (active?.kind === 'thread' && ownsFallbackFocus(fallbackSessionFocusElement(active))) {
        stopFallbackFocus = focusComposerFromFallbackTab(active.id, attachedHostEl);
      }
      if (!landed && focusNowhere && active != null) {
        console.warn(
          `[${hostThreads ? 'agents' : 'terminal'}] reveal focus did not land within its ${REVEAL_FOCUS_LANDING_TIMEOUT_MS}ms bound`,
        );
      }
    }, REVEAL_FOCUS_LANDING_TIMEOUT_MS);
    observer.observe(attachedHostEl, { subtree: true, childList: true });
    scheduleRetry();
    return () => {
      finishReveal();
      stopFallbackFocus?.();
    };
  }, [isShowing, attachedHostEl, hostThreads]);

  const activeIsThread = sessions.some(
    (session) => session.id === activeSessionId && session.kind === 'thread',
  );
  const isOpenThread = (id: string | null) =>
    id !== null && sessions.some((session) => session.id === id && session.kind === 'thread');
  const pairedPartner =
    hostThreads && activeIsThread && splitPair !== null && splitPairHas(splitPair, activeSessionId)
      ? otherInSplitPair(splitPair, activeSessionId)
      : null;
  const splitPartner = isOpenThread(pairedPartner) ? pairedPartner : null;
  const splitPartnerFor = (id: string): string | null => {
    if (!hostThreads || !activeIsThread || !isOpenThread(id)) return null;
    if (id !== activeSessionId) return id === splitPartner ? null : activeSessionId;
    return splitPartner === null &&
      previousActiveSessionId !== activeSessionId &&
      isOpenThread(previousActiveSessionId)
      ? previousActiveSessionId
      : null;
  };
  const splitOfferFor = (id: string): SplitOffer | null => {
    const partner = splitPartnerFor(id);
    return partner === null ? null : offeredSplit(id, partner, activeSessionId, splitPair);
  };
  const splitLayout = splitPartner === null ? 'single' : agentsSplitLayout(splitBox);
  const shownSplitPartner = splitLayout === 'single' ? null : splitPartner;
  const splitThreadIdForView = (() => {
    const partner = sessions.find((s) => s.id === shownSplitPartner);
    return partner?.kind === 'thread' ? partner.threadId : null;
  })();
  const splitThreadInfoForView =
    splitThreadIdForView !== null ? threadInfoById.get(splitThreadIdForView) : undefined;
  const activeThreadIdForView = (() => {
    const active = sessions.find((s) => s.id === activeSessionId);
    return active?.kind === 'thread' ? active.threadId : null;
  })();
  const activeThreadInfoForView =
    activeThreadIdForView !== null ? threadInfoById.get(activeThreadIdForView) : undefined;
  const activeThreadActivityAt = activeThreadInfoForView?.lastActivityAt ?? null;
  const activeThreadStatus = activeThreadInfoForView?.status ?? null;
  const historyCovering = hostThreads && historyOpen && historyMode === 'cover';
  // biome-ignore lint/correctness/useExhaustiveDependencies: activity and status are dep-only, so a visible chat's viewed mark is checked again when either changes.
  useEffect(() => {
    if (!isShowing || historyCovering) return;
    for (const threadId of [activeThreadIdForView, splitThreadIdForView]) {
      if (threadId !== null) getAgentThreadClient().markThreadViewed(threadId);
    }
  }, [
    activeThreadIdForView,
    activeThreadActivityAt,
    activeThreadStatus,
    splitThreadIdForView,
    splitThreadInfoForView?.lastActivityAt,
    splitThreadInfoForView?.status,
    historyCovering,
    isShowing,
  ]);

  const tabDescriptors: TerminalTabDescriptor[] = sessions.map((session) => {
    const label = sessionLabel(session);
    if (session.kind === 'terminal') return { id: session.id, label, icon: terminalTabIcon() };
    const info = threadInfoById.get(session.threadId);
    return {
      id: session.id,
      label,
      icon: <ThreadTabIcon info={info} threadId={session.threadId} />,
      tooltip:
        info === undefined ? undefined : (
          <ThreadTabPeek info={info} threadId={session.threadId} label={label} />
        ),
      tooltipDescription:
        info === undefined
          ? undefined
          : (openedAt) => {
              const lastActivity = timeAgo(info.lastActivityAt, i18n.locale, openedAt) ?? '';
              return t`Last activity ${lastActivity}`;
            },
      srStatus:
        info === undefined ? undefined : (
          <ThreadTabScreenReaderStatus info={info} threadId={session.threadId} />
        ),
    };
  });

  const panelSessions = [...sessions].sort((a, b) => a.ordinal - b.ordinal);
  const shownInPanel = (id: string) => id === activeSessionId || id === shownSplitPartner;
  const secondSplitPaneId = shownSplitPartner === null ? null : (splitPair?.second ?? null);

  const agentChoice: ThreadAgentChoice = {
    agents: enabledRegisteredAgents,
    liveThreadCount,
    switchingThreads,
    onSwitch: switchThreadAgent,
    onOpenChat: openChatWithAgent,
    onPrepare: (agent) => prepareChatLaunchOutsideComposer(agent, getAgentThreadClient()),
    onConfigure: configureAgents,
  };

  const showNewChat = !hostThreads || hasNewSessionDestination;
  const newChatProps = {
    selected: newSessionChoice,
    onLaunchSelected: launchSelectedNewTab,
    showClis: terminalAvailable,
    onPickCli: pickNewChatCli,
    onPickTerminal: pickNewChatTerminal,
    visibleClis: enabledTerminalClis(enabledOverrides, installedClis ?? {}),
  };
  const newButton = showNewChat ? <TerminalNewChatButton {...newChatProps} /> : null;
  const historyNewButton =
    hostThreads && showNewChat ? (
      <TerminalNewChatButton {...newChatProps} presentation="panel" />
    ) : null;

  const historyToggle = hostThreads ? (
    <div className="flex items-center gap-1">
      <ChatWidthMenu />
      <ThreadHistoryToggle
        open={historyOpen}
        panelId={historyPanelId}
        triggerRef={historyToggleRef}
        onOpenChange={setHistoryOpenForPane}
      />
    </div>
  ) : null;

  const showStrip = sessions.length > 0 || (visible && !isWindow);

  useEffect(() => {
    if (!hostTerminals) return;
    if (hostStateReportsRef.current >= MAX_HOST_STATE_REPORTS) return;
    hostStateReportsRef.current += 1;
    emitDiagnosticBreadcrumb('ok-terminal-sessions-host-state', {
      surface,
      sessions: sessions.length,
      hostConnected: hostEl?.isConnected === true,
      hasContainer: container != null,
      attached: attachedHostEl != null,
      terminalVisible: visible,
      showStrip,
      tabs: hostEl?.querySelectorAll('[role="tab"]').length ?? 0,
    });
  }, [
    hostTerminals,
    surface,
    sessions.length,
    hostEl,
    container,
    attachedHostEl,
    visible,
    showStrip,
  ]);
  const emptyAgentStatePreview = readEmptyAgentStatePreview();
  const emptyAgentState =
    emptyAgentStatePreview ??
    (initialRosterThreadIds === null || (effectiveDefaultAgent === null && !agentOptionsSettled)
      ? 'loading'
      : effectiveDefaultAgent === null
        ? agentCatalogFailed
          ? 'agents-unavailable'
          : 'no-agents'
        : emptyAgentLaunchState === 'idle' && waitingThreadLaunch?.settingsPending === true
          ? 'starting'
          : emptyAgentStateFromLaunchState(emptyAgentLaunchState));
  const showEmptyAgentState =
    hostThreads && (sessions.length === 0 || emptyAgentStatePreview !== null);

  const installAgentHint =
    emptyAgentState === 'no-agents' &&
    configureAgents === undefined &&
    !isDesktopPage() &&
    !isCloudHost() &&
    registeredAgents.length === 0 &&
    agentCatalog.data?.agents.some(
      (agent) =>
        agent.harness != null &&
        isInAppAgentEnabled(enabledOverrides, agent.source, agent.id, true, agent.supported),
    )
      ? t`To chat here, check that a supported command-line agent is installed and on the PATH used by OpenKnowledge.`
      : undefined;

  const sessionContent = showEmptyAgentState ? (
    <EmptyAgentSessionsState
      state={emptyAgentState}
      description={installAgentHint}
      onConfigureAgents={configureAgents}
      onRetry={
        emptyAgentState === 'agents-unavailable' ? refetchAgentCatalog : retryFailedAgentLaunch
      }
      actionButtonRef={emptyAgentActionButtonRef}
    />
  ) : sessions.length === 0 ? (
    terminalAvailable ? null : (
      <EmptySessionsState />
    )
  ) : (
    panelSessions.map((session) =>
      session.kind === 'terminal' ? (
        <TabsContent
          key={session.id}
          value={session.id}
          keepMounted
          data-session-id={session.id}
          data-terminal-session={session.id}
          className={cn(
            'm-0 flex min-h-0 flex-1 flex-col overflow-hidden text-sm',
            session.id !== activeSessionId && 'hidden',
            isWindow && 'px-[22px] pb-[22px]',
          )}
        >
          {bridge != null && terminalAvailable ? (
            <TerminalGate
              bridge={bridge}
              launch={session.launch}
              commandId={session.commandId}
              adoptPtyId={session.adoptPtyId}
              adoptFolder={session.adoptFolder}
              cwd={session.startFolder}
              rerun={
                session.rerunOffered && session.restartLaunch !== null
                  ? {
                      name: TERMINAL_CLIS[session.restartLaunch.cli].displayName,
                      onRun: () => runRestoredLaunch(session.id),
                      onDismiss: () => dismissRestoredLaunch(session.id),
                    }
                  : null
              }
              onPtyId={(ptyId) => setSessionPtyId(session.id, ptyId)}
              onExit={
                signInThreadIdOf(session) === undefined
                  ? undefined
                  : () => notifySignInExitOnce(session)
              }
              onTitleChange={(title) => setSessionTitle(session.id, title)}
              onClose={() => closeSession(session.id)}
            />
          ) : null}
        </TabsContent>
      ) : (
        <div
          key={session.id}
          role="tabpanel"
          id={sessionPanelElementId(session.id)}
          aria-labelledby={sessionTabElementId(session.id)}
          tabIndex={shownInPanel(session.id) ? 0 : undefined}
          data-session-id={session.id}
          hidden={!shownInPanel(session.id)}
          inert={shownInPanel(session.id) ? undefined : true}
          onFocusCapture={() => focusSplitPane(session.id)}
          onPointerDownCapture={() => focusSplitPane(session.id)}
          className={cn(
            'm-0 flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden text-sm',
            !shownInPanel(session.id) && 'hidden',
            session.id === secondSplitPaneId &&
              cn('order-last', splitLayout === 'side-by-side' ? 'border-s' : 'border-t'),
          )}
        >
          {shownSplitPartner !== null && shownInPanel(session.id) ? (
            <AgentSplitPaneHeader
              title={sessionLabel(session)}
              focused={session.id === activeSessionId}
              onClose={() => closeSplitPane(session.id)}
            />
          ) : null}
          <ThreadPanel
            threadId={session.threadId}
            info={threadInfoById.get(session.threadId)}
            showConnectionBanner={threadConnectionDown && session.id === activeSessionId}
            active={visible && !historyCovering && session.id === activeSessionId}
          />
        </div>
      ),
    )
  );

  const historyPanel = historyOpen ? (
    <ThreadHistoryPanel
      threads={agentThreads}
      listStatus={listStatus}
      openThreadIds={openThreadIds}
      activeThreadId={activeThreadIdForView}
      onSelectThread={selectHistoryThread}
      mode={historyMode}
      panelId={historyPanelId}
      onDismiss={dismissHistory}
      newChatControl={historyNewButton}
    />
  ) : null;

  const sessionStrip = (
    <TerminalTabStrip
      sessions={tabDescriptors}
      sessionKind={hostThreads ? 'agent' : 'terminal'}
      activeSessionId={activeSessionId}
      onSelect={(id) => {
        if (id !== activeSessionIdRef.current) noteUserArrangement();
        pendingActiveKeyRef.current = null;
        setActiveSessionId(id);
      }}
      onTabActivate={(id) => {
        const session = sessionsRef.current.find((s) => s.id === id);
        if (session != null) queueMicrotask(() => focusSession(session));
      }}
      splitPartnerId={shownSplitPartner}
      splitOffers={hostThreads ? { offerFor: splitOfferFor, open: openSplitOffer } : undefined}
      onCloseSplit={splitPartner !== null ? () => closeSplitPane(splitPartner) : undefined}
      newButton={newButton}
      leadingControls={chatHistorySide === 'start' ? historyToggle : null}
      trailingControls={chatHistorySide === 'end' ? historyToggle : null}
      rowMenu={hostThreads ? <ChatHistorySideMenuItem side={chatHistorySide} /> : undefined}
      rowMenuFocusFallback={hostThreads ? historyToggleRef : undefined}
      onClose={closeSession}
      onRename={renameSession}
      onReorder={reorderSessions}
      onDragActiveChange={(active) => {
        dragActiveRef.current = active;
      }}
      edge={edge}
      onPlacementChange={surface === 'terminal-dock' ? onTerminalPlacementChange : undefined}
      draggable={isWindow}
      className="h-full"
    >
      {hostThreads ? (
        <div
          ref={splitBoxRef}
          data-split-layout={splitLayout}
          className={cn(
            'flex min-h-0 min-w-0 flex-1 overflow-hidden',
            splitLayout === 'side-by-side' ? 'flex-row' : 'flex-col',
          )}
        >
          <ThreadAgentChoiceContext value={agentChoice}>{sessionContent}</ThreadAgentChoiceContext>
        </div>
      ) : (
        sessionContent
      )}
    </TerminalTabStrip>
  );

  const historySurface = historyOpen ? (
    <div
      className={cn(
        'z-20 h-full max-w-full bg-sidebar',
        historyMode === 'cover'
          ? 'absolute inset-0 w-full shadow-xl [-webkit-app-region:no-drag]'
          : cn(
              'w-(--history-panel-width) shrink-0',
              chatHistorySide === 'start' ? 'border-e' : 'border-s',
            ),
      )}
      style={
        {
          '--history-panel-width': `${HISTORY_PANEL_WIDTH_PX}px`,
        } as CSSProperties
      }
      data-testid="agent-thread-history-surface"
      data-side={chatHistorySide}
    >
      {historyPanel}
    </div>
  ) : null;

  const sessionViews = showStrip ? (
    hostThreads ? (
      <ThreadHistorySearchProvider scope={threadScope}>
        <div
          className="relative flex h-full min-h-0 min-w-0 overflow-hidden"
          data-testid="agent-panel-layout"
        >
          {chatHistorySide === 'start' ? historySurface : null}
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col"
            data-testid="agent-panel-session-surface"
            inert={historyCovering ? true : undefined}
          >
            {sessionStrip}
          </div>
          {chatHistorySide === 'end' ? historySurface : null}
        </div>
      </ThreadHistorySearchProvider>
    ) : (
      sessionStrip
    )
  ) : null;

  return (
    <>
      {attachedHostEl != null
        ? createPortal(
            <>
              {sessionViews}
              <span
                ref={announcerRef}
                aria-live="polite"
                aria-atomic="true"
                className="sr-only"
                data-testid="terminal-reorder-announcer"
              />
            </>,
            attachedHostEl,
          )
        : null}
    </>
  );
}

const DOCK_ANNOUNCE_SPACING_MS = 150;
const REORDER_QUIET_MS = 60;

function ThreadPanel({
  threadId,
  info,
  showConnectionBanner,
  active,
}: {
  threadId: string;
  info: ThreadInfo | undefined;
  showConnectionBanner: boolean;
  active: boolean;
}) {
  if (info === undefined) return null;
  const loading = (
    <div
      role="status"
      aria-busy="true"
      className="flex min-h-0 flex-1 items-center justify-center text-muted-foreground"
    >
      <Spinner className="size-5" aria-hidden="true" />
    </div>
  );
  return (
    <>
      {showConnectionBanner ? <ThreadConnectionBanner /> : null}
      <Suspense fallback={loading}>
        <ChatThreadView key={threadId} info={info} active={active} loading={loading} />
      </Suspense>
    </>
  );
}

function ThreadConnectionBanner() {
  const { t } = useLingui();
  return (
    <div
      className="shrink-0 border-warning/30 border-b bg-warning/5 px-3 py-1 text-warning text-xs"
      data-testid="agent-thread-reconnecting"
    >
      {t`Reconnecting to the agent service…`}
    </div>
  );
}

function EmptySessionsState() {
  const { t } = useLingui();
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-muted-foreground text-sm"
      data-testid="sessions-dock-empty"
    >
      {t`Start a chat with the ＋ button, or launch an agent from a page.`}
    </div>
  );
}

function EmptyAgentSessionsState({
  state,
  description,
  onConfigureAgents,
  onRetry,
  actionButtonRef,
}: {
  state: EmptyAgentState;
  description?: string;
  onConfigureAgents?: () => void;
  onRetry: () => void;
  actionButtonRef: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useLingui();
  let content: ReactNode;
  switch (state) {
    case 'idle':
      content = null;
      break;
    case 'loading':
    case 'starting':
      content = (
        <div
          role="status"
          aria-busy="true"
          className="flex items-center gap-2"
          data-testid="sessions-dock-loading"
        >
          <span aria-hidden="true">
            <Spinner className="size-4" />
          </span>
          <span>{state === 'loading' ? t`Loading agents…` : t`Starting the agent…`}</span>
        </div>
      );
      break;
    case 'no-agents':
      content = (
        <div className="flex flex-col items-center gap-2" data-testid="sessions-dock-no-agents">
          <p>{t`No agents enabled.`}</p>
          {description && <p>{description}</p>}
          {onConfigureAgents === undefined ? null : (
            <Button ref={actionButtonRef} type="button" size="sm" onClick={onConfigureAgents}>
              {t`Configure agents`}
            </Button>
          )}
        </div>
      );
      break;
    case 'agents-unavailable':
      content = (
        <div
          className="flex flex-col items-center gap-2"
          data-testid="sessions-dock-agents-unavailable"
        >
          <p>{t`Couldn't load your agents.`}</p>
          <Button ref={actionButtonRef} type="button" size="sm" onClick={onRetry}>
            {t`Try again`}
          </Button>
        </div>
      );
      break;
    case 'failed':
      content = (
        <div className="flex flex-col items-center gap-2" data-testid="sessions-dock-launch-failed">
          <p>{t`Couldn't start the agent thread.`}</p>
          <Button ref={actionButtonRef} type="button" size="sm" onClick={onRetry}>
            {t`Try again`}
          </Button>
        </div>
      );
      break;
    case 'deduped':
      content = (
        <div
          className="flex flex-col items-center gap-2"
          data-testid="sessions-dock-launch-deduped"
        >
          <p>{t`Already starting a chat with this agent — try again in a moment.`}</p>
          <Button ref={actionButtonRef} type="button" size="sm" onClick={onRetry}>
            {t`Try again`}
          </Button>
        </div>
      );
      break;
    default:
      content = assertNeverEmptyAgentState(state);
  }
  return (
    <div
      className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-muted-foreground text-sm"
      data-testid="sessions-dock-empty"
    >
      {content}
    </div>
  );
}

type EmptyAgentState =
  | 'idle'
  | 'loading'
  | 'starting'
  | 'deduped'
  | 'no-agents'
  | 'agents-unavailable'
  | 'failed';

const EMPTY_AGENT_STATES: readonly EmptyAgentState[] = [
  'loading',
  'starting',
  'deduped',
  'no-agents',
  'agents-unavailable',
  'failed',
];

function readEmptyAgentStatePreview(): EmptyAgentState | null {
  if (!import.meta.env.DEV || typeof window === 'undefined') return null;
  const state = new URLSearchParams(window.location.search).get('preview-agent-empty');
  return EMPTY_AGENT_STATES.find((candidate) => candidate === state) ?? null;
}

function assertNeverThreadLaunchOutcome(outcome: never): never {
  throw new Error(`unhandled thread launch outcome: ${String(outcome)}`);
}

function assertNeverEmptyAgentState(state: never): never {
  throw new Error(`unhandled empty agent state: ${String(state)}`);
}

function emptyAgentStateFromLaunchState(state: EmptyAgentLaunchState): EmptyAgentState {
  switch (state) {
    case 'idle':
      return 'idle';
    case 'launching':
      return 'starting';
    case 'deduped':
      return 'deduped';
    case 'failed':
      return 'failed';
    default:
      return assertNeverEmptyAgentLaunchState(state);
  }
}

function assertNeverEmptyAgentLaunchState(state: never): never {
  throw new Error(`unhandled empty agent launch state: ${String(state)}`);
}

function splitOfSessions(
  pair: SplitPair,
  sessions: readonly SessionDescriptor[],
): OkAgentsSplit | undefined {
  const first = sessions.find((session) => session.id === pair.first);
  const second = sessions.find((session) => session.id === pair.second);
  return first?.kind === 'thread' && second?.kind === 'thread'
    ? { first: first.threadId, second: second.threadId }
    : undefined;
}

function splitOfThreads(
  split: OkAgentsSplit,
  sessions: readonly SessionDescriptor[],
): SplitPair | null {
  const sessionOf = (threadId: string) =>
    sessions.find((session) => session.kind === 'thread' && session.threadId === threadId);
  const first = sessionOf(split.first);
  const second = sessionOf(split.second);
  return first === undefined || second === undefined
    ? null
    : { first: first.id, second: second.id };
}

function computePersistKey(
  session: SessionDescriptor,
  ptyMap: ReadonlyMap<string, string>,
): string | null {
  if (session.kind === 'thread') return session.threadId;
  return session.adoptPtyId ?? ptyMap.get(session.id) ?? null;
}

function restartLaunchOf(launch: TerminalLaunchIntent | null): OkTerminalRestartLaunch | null {
  if (launch === null || launch.cli === null || launch.signInThreadId !== undefined) return null;
  return { kind: 'cli', cli: launch.cli };
}

function buildTerminalRestartSnapshot(
  sessions: readonly SessionDescriptor[],
  activeSessionId: string,
): OkTerminalRestartSnapshot {
  const terminals = sessions.filter(
    (session): session is TerminalSessionDescriptor => session.kind === 'terminal',
  );
  const active = terminals.find((session) => session.id === activeSessionId);
  return {
    tabs: terminals.map((session) => ({
      ordinal: session.ordinal,
      customLabel: session.customLabel,
      ...(session.startFolder === null ? {} : { cwd: session.startFolder }),
      ...(session.restartLaunch === null ? {} : { launch: session.restartLaunch }),
    })),
    activeOrdinal: active?.ordinal ?? null,
  };
}

function placeSessionAdditions<T extends { readonly id: string }>(
  kept: readonly T[],
  additions: readonly T[],
  order: readonly string[],
  keyOf: (session: T) => string | null,
): T[] {
  const rankOf = (session: T): number => {
    const key = keyOf(session);
    if (key == null) return Number.POSITIVE_INFINITY;
    const i = order.indexOf(key);
    return i === -1 ? Number.POSITIVE_INFINITY : i;
  };
  const result = [...kept];
  for (const addition of additions) {
    const addRank = rankOf(addition);
    if (addRank === Number.POSITIVE_INFINITY) {
      result.push(addition);
      continue;
    }
    let insertAt = result.length;
    for (let i = 0; i < result.length; i++) {
      if (rankOf(result[i]) > addRank) {
        insertAt = i;
        break;
      }
    }
    result.splice(insertAt, 0, addition);
  }
  return result;
}
