import type { HocuspocusProvider } from '@hocuspocus/provider';
import { passageNoteForAgent } from '@inkeep/openknowledge-core/comments-api';
import type { BrainReadRoute } from '@inkeep/openknowledge-core/handoff';
import type { TerminalPlacement } from '@inkeep/openknowledge-core/terminal-layout';
import {
  type ReactNode,
  Suspense,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { useDismissOnCloseRequest } from '@/components/ui/dismiss-on-close-request';
import { getEditorForDoc } from '@/editor/active-editor';
import { EmojiInsertPopover } from '@/editor/components/EmojiInsertPopover';
import { TagDialog } from '@/editor/components/TagDialog';
import { useDocumentContext } from '@/editor/DocumentContext';
import { RAW_MDX_NAV_EVENT, type RawMdxNavDetail } from '@/editor/extensions/raw-mdx-nav-event';
import { captureModeSwitchAnchor, requestViewInSource } from '@/editor/mode-switch-landing';
import { requestPreviewTabPromotion } from '@/editor/preview-tab-promotion';
import {
  getSelectionContext,
  readCurrentSelectionContext,
  type SelectionSnapshot,
  subscribeSelectionContext,
} from '@/editor/selection-context';
import type { EditorSurface } from '@/editor/selection-stats';
import { rememberPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { usePageEditingSurface } from '@/editor/use-editing-surface';
import {
  announceSourceModeHeld,
  type EditorModeValue,
  sourceModeHeld,
  useEditorMode,
  useHeldEditorMode,
} from '@/editor/use-editor-mode';
import { VIEW_IN_SOURCE_EVENT, type ViewInSourceDetail } from '@/editor/view-in-source-event';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { isAgentSetupShortcut, useOffersAgentSetup } from '@/lib/acp/agent-setup';
import { LAUNCHER_KIND_PANE } from '@/lib/acp/launcher-selection';
import { type PassageNote, passageAttachment } from '@/lib/acp/passage-attachment';
import { useAskAiPassageCards } from '@/lib/acp/use-ask-ai-passage-cards';
import { usePreferredSessionSelection } from '@/lib/acp/use-preferred-session-selection';
import { useHasLinkGraph, useHasLocalFs } from '@/lib/brain-capabilities';
import {
  type DockArrangement,
  dockTerminalPlacement,
  legacyDockArrangement,
  readShownDockArrangement,
  useShownDockArrangementName,
  withDockPaneAtEdge,
  withDockTerminalPlacement,
  withDockTree,
  writeShownDockArrangement,
} from '@/lib/dock-arrangement-store';
import { type DockPaneMove, subscribeDockPaneMoves } from '@/lib/dock-move-requests';
import { readWebDockSessionOrder } from '@/lib/dock-session-persistence';
import type { DockEdge, DockNode } from '@/lib/dock-tree';
import { focusAwayFromHiddenEditor, focusIsOnEditorButton } from '@/lib/editor-hidden-focus';
import { matchesKeyboardShortcut, matchesRendererShortcut } from '@/lib/keyboard-shortcuts';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  isExplicitInitialDocumentNavigation,
  readShownNarrowWorkspaceSession,
  useShownNarrowWorkspaceName,
  writeShownNarrowWorkspaceSession,
} from '@/lib/narrow-workspace-session';
import { isNoteWindow } from '@/lib/note-window-mode';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import {
  assertNeverPaneId,
  type HideablePaneId,
  isPaneId,
  type PaneId,
  paneVisibilityStore,
} from '@/lib/pane-visibility-store';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import {
  armRestoreVisibilityGate,
  consumeRestoreVisibilityGate,
  makeRestoreVisibilityGate,
  noteRestoreVisibilityLevel,
  type RestoreVisibilityGate,
  resetRestoreVisibilityGate,
} from '@/lib/restore-visibility-gate';
import { revealEditorBeforeActing } from '@/lib/reveal-editor';
import { recordTerminalOpened } from '@/lib/terminal-telemetry';
import { useBrain } from '@/lib/use-brain';
import { useDeckSource } from '@/lib/use-deck-source';
import { setViewMenuState, useTerminalAvailable } from '@/lib/view-menu-state-store';
import { useSyncStatus } from '@/presence/use-sync-status';
import { LazyAgentThreadClientBinder, LazySessionsHost } from './AgentsPanel';
import { useAgentThreadLaunches } from './acp/launch/use-agent-thread-launches';
import { type PanelTab, TABS } from './DocPanel';
import {
  EditorArea,
  type EditorAreaHandle,
  type SessionPlacements,
  type WorkspaceHeaderChrome,
} from './EditorArea';
import { EditorHeader } from './EditorHeader';
import { EditorModeToggle } from './EditorModeToggle';
import { EditorSidebarsContextMenu } from './EditorSidebarsContextMenu';
import {
  type AskAiAboutSelectionRequest,
  requestAskAiBox,
  subscribeToAskAiAboutSelection,
} from './handoff/ask-ai-selection-events';
import { composeTerminalSelectionPaste } from './handoff/compose-terminal-selection';
import { requestPreferredSession } from './handoff/preferred-session-events';
import {
  createSelectedTerminalShortcutHandoff,
  type SelectedTerminalShortcut,
} from './handoff/selected-terminal-shortcut';
import {
  subscribeToTerminalCommandRequests,
  type TerminalCommandId,
} from './handoff/terminal-command-events';
import { requestActiveTerminalInput } from './handoff/terminal-input-events';
import {
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchIntent,
  terminalLaunchIntent,
} from './handoff/terminal-launch-events';
import { useAgentChatsAvailable } from './use-agent-chats-available';
import { useDocumentEditorKind } from './use-document-editor-kind';

const EDITOR_PANE_MENU_ACTIONS = [
  'toggle-terminal',
  'move-terminal',
  'new-terminal',
  'toggle-agent-panel',
] as const;

export type EditorMode = EditorModeValue;

type ModeChangeState = {
  documentPath: string | null;
  provider: HocuspocusProvider | null;
  mode: EditorModeValue;
  setMode: (mode: EditorModeValue) => void;
  setPersistedMode: (mode: EditorModeValue) => void;
};

function useModeChangeHandler(state: ModeChangeState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [handleModeChange] = useState(() => (mode: EditorModeValue) => {
    if (mode === 'source' && sourceModeHeld()) {
      announceSourceModeHeld();
      return;
    }
    const currentState = current.current;
    if (currentState.documentPath && currentState.provider && currentState.mode !== mode) {
      captureModeSwitchAnchor({
        from: currentState.mode,
        to: mode,
        documentPath: currentState.documentPath,
        ytext: currentState.provider.document.getText('source'),
      });
      requestPreviewTabPromotion(currentState.documentPath);
    }
    currentState.setMode(mode);
    currentState.setPersistedMode(mode);
  });
  return handleModeChange;
}

type PaneSelectionState = {
  exclusive: boolean;
  readyNarrowSessionKey: string | null;
  narrowSessionKey: string | null;
  narrowSelection: PaneId;
  terminalAvailable: boolean;
  lastInteractedPaneRef: { current: PaneId | null };
  narrowRecentPanesRef: { current: PaneId[] };
  narrowHiddenPanesRef: { current: Set<HideablePaneId> };
  narrowInteractedSinceMountRef: { current: boolean };
  setNarrowSelection: (selected: PaneId) => void;
};

type NarrowRecordState = Pick<
  PaneSelectionState,
  | 'exclusive'
  | 'readyNarrowSessionKey'
  | 'narrowSessionKey'
  | 'lastInteractedPaneRef'
  | 'narrowRecentPanesRef'
  | 'narrowHiddenPanesRef'
>;

function persistNarrowSessionForState(state: NarrowRecordState, selected: PaneId) {
  if (
    !state.exclusive ||
    state.readyNarrowSessionKey !== state.narrowSessionKey ||
    state.narrowSessionKey === null
  )
    return;
  writeShownNarrowWorkspaceSession({
    selected,
    lastInteracted: state.lastInteractedPaneRef.current,
    recent: state.narrowRecentPanesRef.current,
    hidden: [...state.narrowHiddenPanesRef.current],
  });
}

function selectPaneForState(state: PaneSelectionState, pane: PaneId) {
  state.narrowInteractedSinceMountRef.current = true;
  state.lastInteractedPaneRef.current = pane;
  if (pane !== 'editor') state.narrowHiddenPanesRef.current.delete(pane);
  state.narrowRecentPanesRef.current = [
    pane,
    ...state.narrowRecentPanesRef.current.filter((recent) => recent !== pane),
  ];
  if (state.exclusive) {
    state.setNarrowSelection(pane);
    persistNarrowSessionForState(state, pane);
  }
}

function hidePaneForState(state: PaneSelectionState, pane: HideablePaneId) {
  state.narrowInteractedSinceMountRef.current = true;
  state.narrowHiddenPanesRef.current.add(pane);
  if (!state.exclusive) return;
  if (state.narrowSelection === pane) selectPaneForState(state, 'editor');
  else persistNarrowSessionForState(state, state.narrowSelection);
}

function drainPreferredSessionQueue(owner: { active: boolean; pending: number }) {
  if (!owner.active) return;
  while (owner.pending > 0) {
    owner.pending -= 1;
    if (!requestPreferredSession()) {
      owner.pending += 1;
      return;
    }
  }
}

type PreferredRequestCancellationState = {
  kind: ReturnType<typeof usePreferredSessionSelection>['kind'];
  ownerRef: { current: { pending: number } };
};

function cancelPendingPreferredSessionsForState(
  state: PreferredRequestCancellationState,
  pane: PaneId,
) {
  if (LAUNCHER_KIND_PANE[state.kind] === pane) {
    state.ownerRef.current.pending = 0;
  }
}

type PaneVisibilityState = {
  selection: PaneSelectionState;
  cancelPendingRequests: (pane: HideablePaneId) => void;
  setAgentsVisible: (visible: boolean) => void;
  setTerminalVisible: (visible: boolean) => void;
};

function usePaneVisibilityHandlers(state: PaneVisibilityState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [selectPane] = useState(() => (pane: PaneId) => {
    selectPaneForState(current.current.selection, pane);
  });
  const [applyPaneRequest] = useState(() => (pane: HideablePaneId, open: boolean) => {
    const currentState = current.current;
    if (open) {
      selectPaneForState(currentState.selection, pane);
      return;
    }
    currentState.cancelPendingRequests(pane);
    hidePaneForState(currentState.selection, pane);
  });
  const [handleAgentsVisibleChange] = useState(
    () => (visible: boolean, reason?: 'session-close') => {
      const currentState = current.current;
      const selection = currentState.selection;
      if (!visible && reason !== 'session-close') currentState.cancelPendingRequests('agents');
      if (!selection.exclusive) {
        if (visible) selectPaneForState(selection, 'agents');
        else hidePaneForState(selection, 'agents');
        currentState.setAgentsVisible(visible);
        return;
      }
      if (reason === 'session-close') currentState.setAgentsVisible(false);
      if (visible) selectPaneForState(selection, 'agents');
      else hidePaneForState(selection, 'agents');
    },
  );
  const [handleTerminalVisibleChange] = useState(
    () => (visible: boolean, reason?: 'session-close') => {
      const currentState = current.current;
      const selection = currentState.selection;
      if (!visible && reason !== 'session-close') currentState.cancelPendingRequests('terminal');
      if (!selection.exclusive) {
        if (visible && selection.terminalAvailable) selectPaneForState(selection, 'terminal');
        else if (!visible) hidePaneForState(selection, 'terminal');
        currentState.setTerminalVisible(visible);
        return;
      }
      if (reason === 'session-close') currentState.setTerminalVisible(false);
      if (visible && selection.terminalAvailable) selectPaneForState(selection, 'terminal');
      else if (!visible) hidePaneForState(selection, 'terminal');
    },
  );
  return {
    selectPane,
    applyPaneRequest,
    handleAgentsVisibleChange,
    handleTerminalVisibleChange,
  };
}

type SelectionHandoffState = {
  activePath: string | null;
  editingSurface: EditorSurface;
  effectiveEditorVisible: boolean;
  askAiPassageCards: boolean;
  cliCommandName: string | null;
  holdShortcut: (selection: SelectedTerminalShortcut) => boolean;
};

function useSelectionHandoffHandlers(state: SelectionHandoffState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [stageSelection] = useState(
    () =>
      (
        snapshot: SelectionSnapshot,
        options: { newTab: boolean; target?: 'agents'; note?: PassageNote; submit?: boolean },
      ) => {
        const { newTab, target, note, submit = false } = options;
        const { askAiPassageCards, cliCommandName, holdShortcut } = current.current;
        const noteForAgent =
          note === undefined ? '' : passageNoteForAgent(note.text, note.mentions);
        const pasteFor = (route?: BrainReadRoute) =>
          `${composeTerminalSelectionPaste(snapshot.documentPath, snapshot.markdown, route)}\n\n${noteForAgent}`;
        const text = pasteFor();
        const selection = {
          ...(askAiPassageCards ? { passage: passageAttachment(snapshot, note) } : {}),
          ...(cliCommandName === null
            ? {}
            : { scratchText: pasteFor({ kind: 'command', command: cliCommandName }) }),
        };
        if (newTab && target === undefined && holdShortcut({ text, ...selection })) return;
        requestActiveTerminalInput(text, { newTab, submit, target, ...selection });
      },
  );
  const [sendSelectionToTerminal] = useState(() => (newTab: boolean, target?: 'agents') => {
    const { activePath, editingSurface, effectiveEditorVisible } = current.current;
    if (!effectiveEditorVisible || activePath == null) return false;
    const snapshot = readCurrentSelectionContext(activePath, editingSurface);
    if (snapshot === null || snapshot.markdown.trim() === '') return false;
    stageSelection(snapshot, { newTab, target });
    return true;
  });
  const [sendSelectionToAgents] = useState(() => (): boolean => {
    const { askAiPassageCards, editingSurface, effectiveEditorVisible } = current.current;
    if (
      askAiPassageCards &&
      effectiveEditorVisible &&
      editingSurface === 'wysiwyg' &&
      requestAskAiBox()
    )
      return true;
    return sendSelectionToTerminal(false, 'agents');
  });
  const [askAiAboutSelection] = useState(
    () =>
      ({ snapshot, note, submit }: AskAiAboutSelectionRequest) =>
        stageSelection(snapshot, {
          newTab: false,
          target: 'agents',
          submit,
          ...(note === undefined ? {} : { note }),
        }),
  );
  return { sendSelectionToTerminal, sendSelectionToAgents, askAiAboutSelection };
}

type PaneExtentPublisherState = {
  editorAreaRef: { current: EditorAreaHandle | null };
  editorVisible: boolean;
  agentsVisible: boolean;
  terminalVisible: boolean;
  terminalAvailable: boolean;
  agentsAvailable: boolean;
  noteWindow: boolean;
  exclusive: boolean;
};

function usePaneExtentPublisher(state: PaneExtentPublisherState) {
  const current = useRef(state);
  useLayoutEffect(() => {
    current.current = state;
  });
  const [publish] = useState(() => () => {
    const latest = current.current;
    const onScreen = latest.editorAreaRef.current?.panesOnScreen() ?? {
      editor: latest.editorVisible,
      agents: false,
      terminal: false,
    };
    paneVisibilityStore.publish(
      {
        editor: latest.exclusive
          ? { open: latest.editorVisible, onScreen: latest.editorVisible }
          : null,
        agents:
          latest.noteWindow || !latest.agentsAvailable
            ? null
            : { open: latest.agentsVisible, onScreen: latest.agentsVisible && onScreen.agents },
        terminal: latest.terminalAvailable
          ? {
              open: latest.terminalVisible,
              onScreen: latest.terminalVisible && onScreen.terminal,
            }
          : null,
      },
      latest.exclusive,
    );
  });
  return publish;
}

function NoteWindowModeToggle({
  provider,
  documentPath,
  editorMode,
  onModeChange,
}: {
  provider: HocuspocusProvider | null;
  documentPath: string | null;
  editorMode: EditorModeValue;
  onModeChange: (mode: EditorModeValue) => void;
}) {
  const syncStatus = useSyncStatus(provider);
  const deckSource = useDeckSource(provider, documentPath);
  return (
    <EditorModeToggle
      deckSourceOnly={deckSource.isLiveDeck}
      isSourceMode={editorMode === 'source' || deckSource.forcesSource}
      onModeChange={(mode) => deckSource.chooseMode(mode, onModeChange)}
      sourceDisabled={syncStatus !== 'connected' && syncStatus !== 'synced'}
    />
  );
}

type WorkspaceHeaderState = {
  noteWindow: boolean;
  activePath: string | null;
  activeProvider: HocuspocusProvider | null;
  editorMode: EditorModeValue;
  onModeChange: (mode: EditorModeValue) => void;
};

function WorkspaceHeader({
  tabs,
  leading,
  trailing,
  sidebarSwap,
  fileActionsRef,
  state,
}: {
  tabs: ReactNode;
  leading: ReactNode;
  trailing: ReactNode;
  sidebarSwap: boolean;
  fileActionsRef: WorkspaceHeaderChrome['fileActionsRef'];
  state: WorkspaceHeaderState;
}) {
  const activeEditorKind = useDocumentEditorKind(state.activePath);
  const header = (
    <EditorHeader
      leading={leading}
      trailing={trailing}
      fileActionsRef={fileActionsRef}
      noteModeToggle={
        state.noteWindow && activeEditorKind !== null && activeEditorKind !== 'text' ? (
          <NoteWindowModeToggle
            provider={state.activeProvider}
            documentPath={state.activePath}
            editorMode={state.editorMode}
            onModeChange={state.onModeChange}
          />
        ) : null
      }
    >
      {tabs}
    </EditorHeader>
  );
  return sidebarSwap ? <EditorSidebarsContextMenu>{header}</EditorSidebarsContextMenu> : header;
}

function createWorkspaceHeaderRenderer(state: WorkspaceHeaderState) {
  return (tabs: ReactNode, chrome: WorkspaceHeaderChrome) => (
    <WorkspaceHeader
      tabs={tabs}
      leading={chrome.leading}
      trailing={chrome.trailing}
      sidebarSwap={chrome.sidebarSwap}
      fileActionsRef={chrome.fileActionsRef}
      state={state}
    />
  );
}

const RESTORE_UNESTABLISHED_LEVEL = false;

interface BrainDock {
  readonly key: string | null;
  readonly arrangement: DockArrangement;
  readonly edited: boolean;
}

function loadDockArrangement(key: string | null): DockArrangement {
  return (
    (key === null ? null : readShownDockArrangement()) ??
    legacyDockArrangement({ widthPx: window.innerWidth, heightPx: window.innerHeight })
  );
}

function isInCodeEditor(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest('.cm-editor') !== null;
}

export function EditorPane() {
  const readOnly = useDocumentContext().readOnlyDocument !== undefined;
  const localFolder = useHasLocalFs();
  const linkGraph = useHasLinkGraph();
  const chatsAvailable = useAgentChatsAvailable();
  const offersAgentSetup = useOffersAgentSetup() && !readOnly;
  const agentsAvailable = chatsAvailable || offersAgentSetup;
  const askAiPassageCards = useAskAiPassageCards();
  const [persistedMode, setPersistedMode] = useEditorMode();
  const [editorMode, setEditorMode] = useHeldEditorMode(persistedMode);
  const [activeTab, setActiveTab] = useState<PanelTab>(TABS[0].id);
  const desktopBridge = typeof window !== 'undefined' ? (window.okDesktop ?? null) : null;
  const noteWindow = isNoteWindow();
  const workspace = useBrain();
  const belowMainBreakpoint = useNarrowViewport();
  const exclusive = belowMainBreakpoint && !noteWindow;
  const [narrowSelection, setNarrowSelection] = useState<PaneId>('editor');
  const [readyNarrowSessionKey, setReadyNarrowSessionKey] = useState<string | null>(null);
  const lastInteractedPaneRef = useRef<PaneId | null>(null);
  const narrowRecentPanesRef = useRef<PaneId[]>([]);
  const narrowHiddenPanesRef = useRef<Set<HideablePaneId>>(new Set());
  const narrowInteractedSinceMountRef = useRef(false);
  const loadedNarrowSessionKeyRef = useRef<string | null>(null);
  const initialExclusiveRef = useRef(exclusive);
  const [layoutRestoreFocusHold, setLayoutRestoreFocusHold] = useState(false);
  const layoutRestoreFocusHoldRef = useRef(false);
  const wasExclusiveRef = useRef(exclusive);
  const terminalCapable = useTerminalAvailable(desktopBridge);
  const terminalAvailable = !noteWindow && terminalCapable;
  const narrowSessionKey = useShownNarrowWorkspaceName();
  const preferredSessionOwnerKey = workspace?.contentDir ?? null;
  useEffect(() => {
    if (narrowSessionKey === null || loadedNarrowSessionKeyRef.current === narrowSessionKey) return;
    loadedNarrowSessionKeyRef.current = narrowSessionKey;
    if (initialExclusiveRef.current && !narrowInteractedSinceMountRef.current) {
      if (isExplicitInitialDocumentNavigation()) {
        lastInteractedPaneRef.current = 'editor';
        setNarrowSelection('editor');
      } else {
        const stored = offersAgentSetup
          ? undefined
          : readShownNarrowWorkspaceSession(terminalAvailable);
        if (stored !== undefined) {
          lastInteractedPaneRef.current = stored.lastInteracted;
          narrowRecentPanesRef.current = stored.recent;
          narrowHiddenPanesRef.current = new Set(stored.hidden);
          setNarrowSelection(stored.selected);
        }
      }
    }
    setReadyNarrowSessionKey(narrowSessionKey);
  }, [narrowSessionKey, terminalAvailable, offersAgentSetup]);
  useEffect(() => {
    persistNarrowSessionForState(
      {
        exclusive,
        readyNarrowSessionKey,
        narrowSessionKey,
        lastInteractedPaneRef,
        narrowRecentPanesRef,
        narrowHiddenPanesRef,
      },
      narrowSelection,
    );
  }, [exclusive, readyNarrowSessionKey, narrowSessionKey, narrowSelection]);
  const [terminalVisible, setTerminalVisible] = useState<boolean>(RESTORE_UNESTABLISHED_LEVEL);
  const [terminalRestoreRevealNonce, setTerminalRestoreRevealNonce] = useState(0);
  const dockArrangementKey = useShownDockArrangementName();
  const [dock, setDock] = useState<BrainDock>(() => ({
    key: dockArrangementKey,
    arrangement: loadDockArrangement(dockArrangementKey),
    edited: false,
  }));
  if (dock.key !== dockArrangementKey) {
    setDock({
      key: dockArrangementKey,
      arrangement: loadDockArrangement(dockArrangementKey),
      edited: false,
    });
  }
  useEffect(() => {
    if (dock.edited) writeShownDockArrangement(dock.arrangement);
  }, [dock]);
  function updateDockArrangement(update: (current: DockArrangement) => DockArrangement) {
    setDock((current) => {
      const arrangement = update(current.arrangement);
      return arrangement === current.arrangement
        ? current
        : { key: current.key, arrangement, edited: true };
    });
  }
  function changeDockTree(update: (tree: DockNode) => DockNode) {
    updateDockArrangement((current) => withDockTree(current, update(current.tree)));
  }
  const dockTree = dock.arrangement.tree;
  const terminalPlacement = dockTerminalPlacement(dockTree);
  function placeTerminal(placement: TerminalPlacement) {
    updateDockArrangement((current) => withDockTerminalPlacement(current, placement));
  }
  const moveTerminalEvent = useEffectEvent(() => {
    updateDockArrangement((current) =>
      withDockTerminalPlacement(
        current,
        dockTerminalPlacement(current.tree) === 'bottom' ? 'right' : 'bottom',
      ),
    );
  });
  const moveDockPaneEvent = useEffectEvent(({ pane, side }: DockPaneMove) => {
    const rtl = getComputedStyle(document.documentElement).direction === 'rtl';
    const edge: DockEdge =
      side === 'top' || side === 'bottom' ? side : (side === 'left') !== rtl ? 'start' : 'end';
    updateDockArrangement((current) => withDockPaneAtEdge(current, pane, edge));
    paneVisibilityStore.request(pane, true, 'user');
  });
  useEffect(() => {
    if (noteWindow) return;
    return subscribeDockPaneMoves(moveDockPaneEvent);
  }, [noteWindow]);
  const [agentsVisible, setAgentsVisible] = useState<boolean>(() =>
    desktopBridge == null
      ? (readWebDockSessionOrder('agents')?.agentPanelVisible ?? false)
      : RESTORE_UNESTABLISHED_LEVEL,
  );
  useLayoutEffect(() => {
    if (exclusive && !wasExclusiveRef.current) {
      const last = lastInteractedPaneRef.current;
      const candidates: readonly PaneId[] = [
        ...(last === null ? [] : [last]),
        ...narrowRecentPanesRef.current,
      ];
      const next = candidates.find(
        (pane) =>
          pane === 'editor' ||
          (!narrowHiddenPanesRef.current.has(pane) &&
            (pane === 'terminal' ? terminalAvailable : agentsAvailable)),
      );
      setNarrowSelection(next ?? 'editor');
    } else if (!exclusive && wasExclusiveRef.current) {
      layoutRestoreFocusHoldRef.current = true;
      setLayoutRestoreFocusHold(true);
    }
    wasExclusiveRef.current = exclusive;
  }, [exclusive, terminalAvailable, agentsAvailable]);
  const effectiveAgentsVisible =
    agentsAvailable && (exclusive ? narrowSelection === 'agents' : agentsVisible);
  const effectiveTerminalVisible = exclusive
    ? narrowSelection === 'terminal' && terminalAvailable
    : terminalVisible;
  const effectiveEditorVisible =
    !exclusive || (!effectiveAgentsVisible && !effectiveTerminalVisible);
  const installedClis = useInstalledClis();
  const preferredSessionSelection = usePreferredSessionSelection({
    installedClis,
    terminalAvailable,
    threadsAvailable: chatsAvailable,
  });
  const lastPreferredSessionKindRef = useRef(preferredSessionSelection.kind);
  const preferredRequestOwnerRef = useRef<{
    key: string | null;
    hasKnownKey: boolean;
    pending: number;
    active: boolean;
    readyCallback: (() => void) | null;
  }>({
    key: preferredSessionOwnerKey,
    hasKnownKey: preferredSessionOwnerKey !== null,
    pending: 0,
    active: true,
    readyCallback: null,
  });
  useLayoutEffect(() => {
    const owner = preferredRequestOwnerRef.current;
    if (preferredSessionOwnerKey === null) {
      if (owner.hasKnownKey) {
        owner.key = null;
        owner.hasKnownKey = false;
        owner.pending = 0;
      }
    } else if (!owner.hasKnownKey) {
      owner.key = preferredSessionOwnerKey;
      owner.hasKnownKey = true;
    } else if (owner.key !== preferredSessionOwnerKey) {
      owner.key = preferredSessionOwnerKey;
      owner.pending = 0;
    }
  }, [preferredSessionOwnerKey]);
  useLayoutEffect(() => {
    const owner = preferredRequestOwnerRef.current;
    owner.active = true;
    return () => {
      owner.active = false;
      owner.pending = 0;
      owner.readyCallback = null;
    };
  }, []);
  const onPreferredSessionHostReady = () => {
    const owner = preferredRequestOwnerRef.current;
    if (owner.readyCallback !== onPreferredSessionHostReady) return;
    drainPreferredSessionQueue(owner);
  };
  useLayoutEffect(() => {
    preferredRequestOwnerRef.current.readyCallback = onPreferredSessionHostReady;
  });
  useEffect(() => {
    if (lastPreferredSessionKindRef.current === preferredSessionSelection.kind) return;
    lastPreferredSessionKindRef.current = preferredSessionSelection.kind;
    drainPreferredSessionQueue(preferredRequestOwnerRef.current);
  }, [preferredSessionSelection.kind]);
  const [dockRestoreSettled, setDockRestoreSettled] = useState(false);
  const restoreRevealRef = useRef(false);
  const terminalRestoreGateRef = useRef<RestoreVisibilityGate>(
    makeRestoreVisibilityGate(terminalVisible),
  );
  const agentsRestoreGateRef = useRef<RestoreVisibilityGate>(
    makeRestoreVisibilityGate(agentsVisible),
  );
  const [terminalLaunch, setTerminalLaunch] = useState<TerminalLaunchIntent | null>(null);
  const [selectedShortcut] = useState(createSelectedTerminalShortcutHandoff);
  useLayoutEffect(() => selectedShortcut.clear, [selectedShortcut]);
  useLayoutEffect(() => {
    if (!terminalAvailable) selectedShortcut.cancel('terminal');
    if (!chatsAvailable) selectedShortcut.cancel('agents');
  }, [selectedShortcut, terminalAvailable, chatsAvailable]);
  const [terminalCommand, setTerminalCommand] = useState<{
    id: TerminalCommandId;
    nonce: number;
  } | null>(null);
  const [agentsFocusRevealNonce, setAgentsFocusRevealNonce] = useState(0);
  const [terminalFocusRevealNonce, setTerminalFocusRevealNonce] = useState(0);
  const agentsHostRendered = chatsAvailable && !noteWindow;
  const [agentsRevealNonceWithoutHost, setAgentsRevealNonceWithoutHost] = useState(0);
  const [terminalRevealNonceWithoutHost, setTerminalRevealNonceWithoutHost] = useState(0);
  useLayoutEffect(() => {
    if (!agentsHostRendered) setAgentsRevealNonceWithoutHost(agentsFocusRevealNonce);
  }, [agentsHostRendered, agentsFocusRevealNonce]);
  useLayoutEffect(() => {
    if (!terminalAvailable) setTerminalRevealNonceWithoutHost(terminalFocusRevealNonce);
  }, [terminalAvailable, terminalFocusRevealNonce]);
  const [placements, setPlacements] = useState<SessionPlacements>({
    terminal: { container: null, isShowing: false },
    agents: { container: null, isShowing: false },
    editorRegion: null,
  });
  const launchNonceRef = useRef(0);

  const editorAreaRef = useRef<EditorAreaHandle>(null);
  const paneSelectionState: PaneSelectionState = {
    exclusive,
    readyNarrowSessionKey,
    narrowSessionKey,
    narrowSelection,
    terminalAvailable,
    lastInteractedPaneRef,
    narrowRecentPanesRef,
    narrowHiddenPanesRef,
    narrowInteractedSinceMountRef,
    setNarrowSelection,
  };
  const preferredCancellationState: PreferredRequestCancellationState = {
    kind: preferredSessionSelection.kind,
    ownerRef: preferredRequestOwnerRef,
  };

  const { selectPane, applyPaneRequest, handleAgentsVisibleChange, handleTerminalVisibleChange } =
    usePaneVisibilityHandlers({
      selection: paneSelectionState,
      cancelPendingRequests: (pane) => {
        selectedShortcut.cancel(pane);
        cancelPendingPreferredSessionsForState(preferredCancellationState, pane);
      },
      setAgentsVisible,
      setTerminalVisible,
    });

  useDismissOnCloseRequest('pane', exclusive && effectiveAgentsVisible, () =>
    applyPaneRequest('agents', false),
  );

  useEffect(() => {
    if (exclusive || noteWindow) return;
    const recordInteraction = (event: Event) => {
      if (event.type === 'focusin') {
        if (layoutRestoreFocusHoldRef.current) return;
      } else if (layoutRestoreFocusHoldRef.current) {
        layoutRestoreFocusHoldRef.current = false;
        setLayoutRestoreFocusHold(false);
      }
      if (event.type === 'keydown' && event.defaultPrevented) return;
      if (!(event.target instanceof Element)) return;
      const card = event.target.closest<HTMLElement>('[data-slot="pane-card"][data-pane]');
      const pane = card?.getAttribute('data-pane');
      if (!isPaneId(pane)) return;
      selectPane(pane);
    };
    document.addEventListener('focusin', recordInteraction, true);
    document.addEventListener('pointerdown', recordInteraction, true);
    document.addEventListener('keydown', recordInteraction, true);
    return () => {
      document.removeEventListener('focusin', recordInteraction, true);
      document.removeEventListener('pointerdown', recordInteraction, true);
      document.removeEventListener('keydown', recordInteraction, true);
    };
  }, [exclusive, noteWindow, selectPane]);

  useEffect(() => {
    if (
      (narrowSelection === 'agents' && !agentsAvailable) ||
      (narrowSelection === 'terminal' && !terminalAvailable)
    ) {
      if (exclusive) selectPane('editor');
      else setNarrowSelection('editor');
    }
  }, [exclusive, agentsAvailable, terminalAvailable, narrowSelection, selectPane]);

  const keepFocusWithoutEditorButton = useEffectEvent(() => {
    if (focusIsOnEditorButton()) placements.editorRegion?.focus();
  });
  useLayoutEffect(() => {
    if (!exclusive) keepFocusWithoutEditorButton();
  }, [exclusive]);

  const publishPaneVisibility = usePaneExtentPublisher({
    editorAreaRef,
    editorVisible: effectiveEditorVisible,
    agentsVisible: effectiveAgentsVisible,
    terminalVisible: effectiveTerminalVisible,
    terminalAvailable,
    agentsAvailable,
    noteWindow,
    exclusive,
  });

  useLayoutEffect(publishPaneVisibility);

  useLayoutEffect(() => {
    return paneVisibilityStore.subscribeRequests(({ pane, open, reason }) => {
      if (noteWindow) return;
      if (pane === 'editor') {
        if (open) selectPane('editor');
        return;
      }
      if (pane === 'agents' && !agentsAvailable) return;
      if (pane === 'agents' && open && reason === 'user')
        setAgentsFocusRevealNonce((nonce) => nonce + 1);
      if (pane === 'terminal' && terminalAvailable && open && reason === 'user')
        setTerminalFocusRevealNonce((nonce) => nonce + 1);
      if (exclusive) {
        if (pane === 'terminal' && !terminalAvailable) return;
        applyPaneRequest(pane, open);
        return;
      }
      switch (pane) {
        case 'agents':
          applyPaneRequest(pane, open);
          setAgentsVisible(open);
          return;
        case 'terminal':
          applyPaneRequest(pane, open);
          if (terminalAvailable) setTerminalVisible(open);
          return;
        default:
          return assertNeverPaneId(pane);
      }
    });
  }, [noteWindow, terminalAvailable, agentsAvailable, exclusive, selectPane, applyPaneRequest]);

  function focusEditorOrFallback() {
    if (effectiveEditorVisible) placements.editorRegion?.focus();
    else focusAwayFromHiddenEditor();
  }

  function launchNewChat() {
    if (!requestPreferredSession()) preferredRequestOwnerRef.current.pending += 1;
  }

  const { activePath, activeProvider } = useDocumentContext();
  const { deckSource: activeDeckSource, fixedSurface: fixedEditingSurface } = usePageEditingSurface(
    activePath,
    activeProvider,
  );
  const editingSurface = fixedEditingSurface ?? editorMode;
  const { sendSelectionToTerminal, sendSelectionToAgents, askAiAboutSelection } =
    useSelectionHandoffHandlers({
      activePath,
      editingSurface,
      effectiveEditorVisible,
      askAiPassageCards,
      cliCommandName: desktopBridge?.cliCommandName ?? null,
      holdShortcut: (selection) => {
        if (desktopBridge === null || noteWindow) return false;
        const panes = [
          ...(terminalAvailable ? (['terminal'] as const) : []),
          ...(chatsAvailable ? (['agents'] as const) : []),
        ];
        return selectedShortcut.hold(selection, panes);
      },
    });

  useEffect(() => {
    function onRawMdxNav(e: Event) {
      const detail = (e as CustomEvent<RawMdxNavDetail>).detail;
      if (detail && activePath) {
        rememberPendingSourceNavigation(activePath, { kind: 'raw-mdx', detail });
      }
      setEditorMode('source');
    }
    window.addEventListener(RAW_MDX_NAV_EVENT, onRawMdxNav);
    return () => window.removeEventListener(RAW_MDX_NAV_EVENT, onRawMdxNav);
  }, [activePath, setEditorMode]);

  const launchNewChatEvent = useEffectEvent(() => launchNewChat());
  const toggleAgentsEvent = useEffectEvent(() => {
    const next = !effectiveAgentsVisible;
    if (next) setAgentsFocusRevealNonce((nonce) => nonce + 1);
    else if (offersAgentSetup && placements.agents.container?.contains(document.activeElement))
      focusEditorOrFallback();
    handleAgentsVisibleChange(next);
  });
  const showTerminalEvent = useEffectEvent(() => {
    if (!effectiveTerminalVisible) setTerminalFocusRevealNonce((nonce) => nonce + 1);
    handleTerminalVisibleChange(true);
  });
  const toggleTerminalEvent = useEffectEvent(() => {
    if (effectiveTerminalVisible) handleTerminalVisibleChange(false);
    else showTerminalEvent();
  });

  useEffect(() => {
    if (noteWindow) return;
    return subscribeLocalMenuAction(EDITOR_PANE_MENU_ACTIONS, (action) => {
      if (action === 'toggle-terminal' && terminalAvailable) {
        toggleTerminalEvent();
      } else if (action === 'move-terminal' && terminalAvailable) {
        moveTerminalEvent();
      } else if (action === 'new-terminal' && terminalAvailable) {
        showTerminalEvent();
      } else if (action === 'toggle-agent-panel' && agentsAvailable) {
        if (chatsAvailable && sendSelectionToAgents()) return;
        toggleAgentsEvent();
      }
    });
  }, [noteWindow, terminalAvailable, agentsAvailable, chatsAvailable, sendSelectionToAgents]);

  useEffect(() => {
    const hasNativeMenu = window.okDesktop != null;
    function handleKeyDown(event: KeyboardEvent) {
      if (!matchesRendererShortcut(event, 'toggle-terminal-panel', hasNativeMenu)) return;
      if (isOverlayLayerOpen()) return;
      if (!terminalAvailable) return;
      event.preventDefault();
      toggleTerminalEvent();
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [terminalAvailable]);

  useEffect(() => {
    if (!chatsAvailable) return;
    return subscribeToAskAiAboutSelection((request) => {
      askAiAboutSelection(request);
    });
  }, [chatsAvailable, askAiAboutSelection]);

  useEffect(() => {
    if (!agentsAvailable || window.okDesktop != null) return;
    function handleKeyDown(event: KeyboardEvent) {
      const pressed = chatsAvailable
        ? matchesKeyboardShortcut(event, 'toggle-agent-panel')
        : isAgentSetupShortcut(event);
      if (!pressed) return;
      if (isOverlayLayerOpen()) return;
      if (!chatsAvailable && event.defaultPrevented) return;
      event.preventDefault();
      if (chatsAvailable && sendSelectionToAgents()) return;
      toggleAgentsEvent();
    }
    function handleKeyDownBeforeTarget(event: KeyboardEvent) {
      if (chatsAvailable || !isInCodeEditor(event.target)) handleKeyDown(event);
    }
    window.addEventListener('keydown', handleKeyDownBeforeTarget, { capture: true });
    if (!chatsAvailable) window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDownBeforeTarget, { capture: true });
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [agentsAvailable, chatsAvailable, sendSelectionToAgents]);

  useEffect(() => {
    if (!localFolder && !terminalAvailable) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (!matchesKeyboardShortcut(event, 'new-terminal-tab')) return;
      if (isOverlayLayerOpen()) return;
      event.preventDefault();
      if (!sendSelectionToTerminal(true)) launchNewChatEvent();
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [localFolder, terminalAvailable, sendSelectionToTerminal]);

  useEffect(() => {
    if (!localFolder && !terminalAvailable) return;
    return subscribeToTerminalCommandRequests((id) => {
      if (!terminalAvailable) return;
      selectPane('terminal');
      if (!exclusive) setTerminalVisible(true);
      launchNonceRef.current += 1;
      setTerminalCommand({ id, nonce: launchNonceRef.current });
    });
  }, [localFolder, exclusive, terminalAvailable, selectPane]);

  useEffect(() => {
    if (!localFolder && !terminalAvailable) return;
    return subscribeToTerminalLaunchRequests((request) => {
      if (!terminalAvailable) return;
      selectPane('terminal');
      if (!exclusive) setTerminalVisible(true);
      launchNonceRef.current += 1;
      setTerminalLaunch(terminalLaunchIntent(request, launchNonceRef.current));
    });
  }, [localFolder, exclusive, terminalAvailable, selectPane]);

  const chatLaunches = useAgentThreadLaunches(chatsAvailable, () => {
    selectPane('agents');
    if (!exclusive) {
      if (agentsVisible) paneVisibilityStore.request('agents', true);
      else setAgentsVisible(true);
    }
  });

  useEffect(() => {
    if (!terminalVisible) setTerminalLaunch(null);
  }, [terminalVisible]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    noteRestoreVisibilityLevel(terminalRestoreGateRef, terminalVisible);
    if (!dockRestoreSettled) return;
    if (!consumeRestoreVisibilityGate(terminalRestoreGateRef)) return;
    window.okDesktop.editor?.notifyViewMenuStateChanged?.({
      terminalVisible: effectiveTerminalVisible,
      wideIntent: { terminalVisible },
    });
  }, [terminalVisible, effectiveTerminalVisible, dockRestoreSettled]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    if (!dockRestoreSettled) return;
    setViewMenuState({ terminalPlacement });
    window.okDesktop?.editor?.notifyViewMenuStateChanged?.({ terminalPlacement });
  }, [terminalPlacement, dockRestoreSettled]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    noteRestoreVisibilityLevel(agentsRestoreGateRef, agentsVisible);
    if (!dockRestoreSettled) return;
    if (!consumeRestoreVisibilityGate(agentsRestoreGateRef)) return;
    window.okDesktop.editor?.notifyViewMenuStateChanged?.({
      agentPanelVisible: effectiveAgentsVisible,
      wideIntent: { agentPanelVisible: agentsVisible },
    });
  }, [agentsVisible, effectiveAgentsVisible, dockRestoreSettled]);

  useEffect(() => {
    setViewMenuState({
      agentPanelVisible: effectiveAgentsVisible,
      terminalVisible: effectiveTerminalVisible,
    });
  }, [effectiveAgentsVisible, effectiveTerminalVisible]);

  useEffect(() => {
    let last: boolean | null = null;
    const publish = () => {
      const snapshot = activePath === null ? null : getSelectionContext(activePath, editingSurface);
      const hasEditorSelection = effectiveEditorVisible && (snapshot?.markdown ?? '').trim() !== '';
      if (hasEditorSelection === last) return;
      last = hasEditorSelection;
      setViewMenuState({ hasEditorSelection });
      window.okDesktop?.editor.notifyViewMenuStateChanged({ hasEditorSelection });
    };
    publish();
    return subscribeSelectionContext(publish);
  }, [activePath, editingSurface, effectiveEditorVisible]);

  useEffect(() => {
    if (noteWindow) {
      setDockRestoreSettled(true);
      return;
    }
    const bridge = window.okDesktop;
    if (bridge == null) return;
    if (typeof bridge.terminal?.getDockState !== 'function') {
      setDockRestoreSettled(true);
      return;
    }
    let cancelled = false;
    let abandoned = false;
    const restoreDeadline = window.setTimeout(() => {
      abandoned = true;
      armRestoreVisibilityGate(terminalRestoreGateRef);
      armRestoreVisibilityGate(agentsRestoreGateRef);
      console.warn(
        `[dock] dock-state restore exceeded its ${RESTORE_SETTLE_TIMEOUT_MS}ms bound; the agents panel and terminal start closed; a read that still lands reveals nothing; each level still unrestored is withheld from the view menu and the dock record, so a later reveal or toggle still publishes`,
      );
      setDockRestoreSettled(true);
    }, RESTORE_SETTLE_TIMEOUT_MS);
    void bridge.terminal
      .getDockState()
      .then((state) => {
        if (cancelled || abandoned) return;
        setAgentsVisible((current) => (current ? current : state.agentPanelVisible === true));
        if (!state.terminalVisible) return;
        restoreRevealRef.current = true;
        setTerminalRestoreRevealNonce((nonce) => nonce + 1);
        setTerminalVisible(true);
      })
      .catch((err) => {
        if (cancelled) return;
        if (!abandoned) {
          armRestoreVisibilityGate(terminalRestoreGateRef);
          armRestoreVisibilityGate(agentsRestoreGateRef);
        }
        console.error(
          '[dock] dock-state restore failed; the agents panel and terminal start closed without their saved state applied; each un-restored level is withheld from the view menu and the dock record, so a later reveal or toggle still publishes:',
          err,
        );
      })
      .finally(() => {
        window.clearTimeout(restoreDeadline);
        if (!cancelled) setDockRestoreSettled(true);
      });
    return () => {
      cancelled = true;
      abandoned = true;
      window.clearTimeout(restoreDeadline);
      resetRestoreVisibilityGate(terminalRestoreGateRef);
      resetRestoreVisibilityGate(agentsRestoreGateRef);
    };
  }, [noteWindow]);

  useEffect(() => {
    if (window.okDesktop == null) return;
    if (restoreRevealRef.current) {
      restoreRevealRef.current = false;
      return;
    }
    if (terminalVisible) recordTerminalOpened();
  }, [terminalVisible]);

  const handleModeChange = useModeChangeHandler({
    documentPath: activePath,
    provider: activeProvider,
    mode: activeDeckSource.mode === 'latched' ? 'source' : editorMode,
    setMode: setEditorMode,
    setPersistedMode,
  });

  const toggleEditorModeEvent = useEffectEvent(() => {
    if (activeDeckSource.mode === 'latched') {
      activeDeckSource.chooseMode('wysiwyg', handleModeChange);
      return;
    }
    if (fixedEditingSurface !== null) return;
    handleModeChange(editorMode === 'source' ? 'wysiwyg' : 'source');
  });
  const canViewInSource =
    editingSurface === 'wysiwyg' && Boolean(activePath) && Boolean(activeProvider);

  const requestViewInSourceEvent = useEffectEvent(() => {
    if (sourceModeHeld()) {
      announceSourceModeHeld();
      return;
    }
    if (!canViewInSource || !activePath || !activeProvider) return;
    revealEditorBeforeActing();
    const editor = getEditorForDoc(activePath);
    if (!editor) return;
    requestViewInSource({
      editor,
      documentPath: activePath,
      ytext: activeProvider.document.getText('source'),
    });
  });

  useEffect(() => {
    window.okDesktop?.editor.notifyViewMenuStateChanged({ canViewInSource });
  }, [canViewInSource]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (matchesKeyboardShortcut(event, 'toggle-editor-mode')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        toggleEditorModeEvent();
        return;
      }
      if (matchesKeyboardShortcut(event, 'view-source-at-cursor')) {
        if (isOverlayLayerOpen()) return;
        event.preventDefault();
        requestViewInSourceEvent();
      }
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, []);

  useEffect(() => {
    return subscribeLocalMenuAction(['toggle-source'], () => {
      requestViewInSourceEvent();
    });
  }, []);

  useEffect(() => {
    function onViewInSource(e: Event) {
      const detail = (e as CustomEvent<ViewInSourceDetail>).detail;
      if (detail?.documentPath === activePath) setEditorMode('source');
    }
    window.addEventListener(VIEW_IN_SOURCE_EVENT, onViewInSource);
    return () => window.removeEventListener(VIEW_IN_SOURCE_EVENT, onViewInSource);
  }, [activePath, setEditorMode]);

  return (
    <>
      <Suspense fallback={null}>{chatsAvailable && <LazyAgentThreadClientBinder />}</Suspense>
      <div className="flex min-h-0 flex-1">
        <div className="flex min-w-0 flex-1 flex-col">
          <EditorArea
            ref={editorAreaRef}
            onPaneExtentChange={publishPaneVisibility}
            editorMode={editorMode}
            onModeChange={handleModeChange}
            activeTab={activeTab}
            onActiveTabChange={setActiveTab}
            terminalBridge={terminalAvailable ? desktopBridge : null}
            editorVisible={effectiveEditorVisible}
            terminalVisible={noteWindow || !terminalAvailable ? false : effectiveTerminalVisible}
            agentsVisible={!agentsAvailable || noteWindow ? false : effectiveAgentsVisible}
            agentsFocusRevealNonce={agentsFocusRevealNonce}
            dockTree={dockTree}
            onDockTreeChange={changeDockTree}
            onSessionPlacements={setPlacements}
            renderWorkspaceHeader={createWorkspaceHeaderRenderer({
              noteWindow,
              activePath,
              activeProvider,
              editorMode,
              onModeChange: handleModeChange,
            })}
          />
        </div>
      </div>
      {!agentsHostRendered ? null : (
        <Suspense fallback={null}>
          <LazySessionsHost
            surface="agents-panel"
            bridge={desktopBridge}
            terminalCapable={terminalAvailable}
            visible={effectiveAgentsVisible}
            wideVisible={agentsVisible}
            onVisibleChange={handleAgentsVisibleChange}
            onPreferredSessionHostReady={onPreferredSessionHostReady}
            selectedShortcut={selectedShortcut}
            agentsVisibilityRestoreSettled={desktopBridge == null || dockRestoreSettled}
            chatLaunches={chatLaunches}
            focusRevealRequestNonce={agentsFocusRevealNonce - agentsRevealNonceWithoutHost}
            installedClis={installedClis}
            container={placements.agents.container}
            isShowing={placements.agents.isShowing}
            revealFocusHold={layoutRestoreFocusHold}
            onRequestEditorFocus={focusEditorOrFallback}
          />
        </Suspense>
      )}
      {terminalAvailable ? (
        <Suspense fallback={null}>
          <LazySessionsHost
            surface="terminal-dock"
            terminalPlacement={terminalPlacement}
            onTerminalPlacementChange={placeTerminal}
            bridge={desktopBridge}
            terminalCapable
            visible={effectiveTerminalVisible}
            terminalRestoreRevealNonce={terminalRestoreRevealNonce}
            focusRevealRequestNonce={terminalFocusRevealNonce - terminalRevealNonceWithoutHost}
            onVisibleChange={handleTerminalVisibleChange}
            onPreferredSessionHostReady={onPreferredSessionHostReady}
            selectedShortcut={selectedShortcut}
            launch={terminalLaunch}
            commandLaunch={terminalCommand}
            installedClis={installedClis}
            container={placements.terminal.container}
            isShowing={placements.terminal.isShowing}
            revealFocusHold={layoutRestoreFocusHold}
            onRequestEditorFocus={focusEditorOrFallback}
          />
        </Suspense>
      ) : null}
      {!readOnly && linkGraph && <TagDialog />}
      {!readOnly && <EmojiInsertPopover />}
    </>
  );
}
