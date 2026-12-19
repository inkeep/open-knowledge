import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { type HomeKey, homeKey, type PlaceRef } from '@inkeep/openknowledge-core/names';
import { useLingui } from '@lingui/react/macro';
import {
  type ComponentProps,
  type ReactNode,
  type SetStateAction,
  Suspense,
  use,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { createPortal, flushSync } from 'react-dom';
import { preserveCurrentFocus } from '@/cloud-web/brain-switch';
import { ShellPageCard, ShellPageFrame } from '@/cloud-web/ShellPage';
import { usePresentedRoute } from '@/cloud-web/use-shell-location';
import { AgentSetupCard } from '@/components/AgentSetupCard';
import {
  AgentsPanelMount,
  LazyAgentThreadClientBinder,
  LazySessionsHost,
} from '@/components/AgentsPanel';
import { useAgentThreadLaunches } from '@/components/acp/launch/use-agent-thread-launches';
import { AppHeaderHostContext, type AppHeaderSlots } from '@/components/app-header-host';
import { DockWorkspace } from '@/components/DockWorkspace';
import { HeaderHomePaneButtons } from '@/components/HeaderPaneButtons';
import { desktopTerminalLaunch } from '@/components/handoff/DesktopTerminalLaunchProvider';
import { requestPreferredSession } from '@/components/handoff/preferred-session-events';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import {
  subscribeToTerminalLaunchRequests,
  type TerminalLaunchIntent,
  terminalLaunchIntent,
} from '@/components/handoff/terminal-launch-events';
import { PANE_LABEL } from '@/components/pane-icons';
import { TerminalPaneMount } from '@/components/TerminalPaneMount';
import { useDismissOnCloseRequest } from '@/components/ui/dismiss-on-close-request';
import { PANE_CARD_GAP_PX } from '@/components/ui/pane-card';
import { useInstalledClis } from '@/hooks/use-installed-clis';
import { useNarrowViewport } from '@/hooks/use-narrow-viewport';
import { useTrailingOverflow } from '@/hooks/use-trailing-overflow';
import { desktopHostsAgents } from '@/lib/acp/agent-host';
import { AGENT_SETUP_SHORTCUT, isAgentSetupShortcut } from '@/lib/acp/agent-setup';
import { appliedWindowView, subscribeAppliedWindowView } from '@/lib/applied-window-report';
import { dockTerminalPlacement } from '@/lib/dock-arrangement-store';
import { dockPaneMinExtent } from '@/lib/dock-layout';
import { DEFAULT_DOCK_TREE, type DockNode } from '@/lib/dock-tree';
import { matchesRendererShortcut } from '@/lib/keyboard-shortcuts';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { RESTORE_SETTLE_TIMEOUT_MS } from '@/lib/restore-settle-timeout';
import {
  armRestoreVisibilityGate,
  consumeRestoreVisibilityGate,
  makeRestoreVisibilityGate,
  noteRestoreVisibilityLevel,
  resetRestoreVisibilityGate,
} from '@/lib/restore-visibility-gate';
import { TerminalHostLeavingContext } from '@/lib/terminal-host-leaving';
import { recordTerminalOpened } from '@/lib/terminal-telemetry';
import { useTerminalAvailable } from '@/lib/view-menu-state-store';
import {
  readWindowControlsReserve,
  subscribeWindowControlsReserve,
} from '@/lib/window-controls-reserve';
import { OpenHomeAgentSetupContext } from './home-agent-setup-context';
import { useBrainListRefreshOnAgentTurns } from './use-brain-list-refresh';

function mainShowsHome(home: HomeKey): boolean {
  const view = appliedWindowView();
  return view?.kind === 'home' && homeKey(view.place) === home;
}

function afterMainShowsHome(home: HomeKey, run: () => void): () => void {
  if (mainShowsHome(home)) {
    run();
    return () => {};
  }
  const stop = subscribeAppliedWindowView(() => {
    if (!mainShowsHome(home)) return;
    stop();
    run();
  });
  return stop;
}

export function HomeAgentChatPage({
  ref,
  home,
  ...props
}: ComponentProps<'main'> & { home: PlaceRef }) {
  const [main, setMain] = useState<HTMLElement | null>(null);
  function attachPage(element: HTMLElement | null) {
    setMain(element);
    if (typeof ref === 'function') ref(element);
    else if (ref) ref.current = element;
  }
  const page = <ShellPageCard ref={attachPage} tabIndex={-1} {...props} />;
  const bridge = window.okDesktop;
  const pageHome = homeKey(home);
  const header = use(AppHeaderHostContext);
  return (
    <ShellPageFrame>
      {desktopHostsAgents() && bridge !== undefined ? (
        <HomeAgentsDock
          key={pageHome}
          bridge={bridge}
          header={header?.slots ?? null}
          home={pageHome}
          page={page}
          focusPage={() => main?.focus()}
        />
      ) : home.host === 'cloud' && bridge === undefined ? (
        <HomeAgentSetup key={pageHome} page={page} focusPage={() => main?.focus()} />
      ) : (
        page
      )}
    </ShellPageFrame>
  );
}

function HomeAgentSetup({ page, focusPage }: { page: ReactNode; focusPage: () => void }) {
  const header = use(AppHeaderHostContext)?.slots ?? null;
  const narrow = useNarrowViewport();
  const { pagePath } = usePresentedRoute();
  const [shown, setShown] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const pageBox = useRef<HTMLDivElement>(null);
  const covered = shown && narrow;
  const open = () => {
    preserveCurrentFocus(pagePath);
    flushSync(() => setShown(true));
    heading.current?.focus();
  };
  const close = () => {
    const focusInPanel = panel.current?.contains(document.activeElement) === true;
    flushSync(() => setShown(false));
    if (focusInPanel) focusPage();
  };
  useDismissOnCloseRequest('pane', covered, close);
  const toggle = () => (shown ? close() : open());
  useLayoutEffect(() => {
    if (covered && pageBox.current?.contains(document.activeElement)) heading.current?.focus();
  }, [covered]);
  const toggleEvent = useEffectEvent(toggle);
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (!isAgentSetupShortcut(event)) return;
      if (isOverlayLayerOpen()) return;
      event.preventDefault();
      toggleEvent();
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, []);
  return (
    <OpenHomeAgentSetupContext value={open}>
      <div className="relative flex min-h-0 flex-1 gap-2">
        <div ref={pageBox} className="flex min-h-0 min-w-0 flex-1" inert={covered}>
          {page}
        </div>
        {shown ? (
          <div className="flex min-h-0 w-85 max-w-1/2 shrink-0 max-md:absolute max-md:inset-0 max-md:z-10 max-md:w-auto max-md:max-w-none">
            <AgentsPanelMount ref={panel} shown>
              <AgentSetupCard headingRef={heading} />
            </AgentsPanelMount>
          </div>
        ) : null}
      </div>
      {header === null
        ? null
        : createPortal(
            <HeaderHomePaneButtons
              agents={{ pressed: shown, onPress: toggle, shortcutId: AGENT_SETUP_SHORTCUT }}
              terminal={null}
              compact={narrow}
            />,
            header.paneSlot,
          )}
    </OpenHomeAgentSetupContext>
  );
}

function HomeAgentsDock({
  bridge,
  header,
  home,
  page,
  focusPage,
}: {
  bridge: OkDesktopBridge;
  header: AppHeaderSlots | null;
  home: HomeKey;
  page: ReactNode;
  focusPage: () => void;
}) {
  const { t, i18n } = useLingui();
  const controlsReserve = useSyncExternalStore(
    subscribeWindowControlsReserve,
    readWindowControlsReserve,
    readWindowControlsReserve,
  );
  const { overflowed: compact } = useTrailingOverflow({
    header: header?.header ?? null,
    leading: header?.leading ?? null,
    trailing: header?.trailing ?? null,
    centre: header?.centre ?? null,
    signature: [i18n.locale, controlsReserve].join('|'),
    deferRemeasure: false,
    slack: 0,
    measureTrailingWidth: ({ trailing }) => trailing.offsetWidth,
    measureAvailableWidth: ({ header: bar, trailing }) =>
      (bar.clientWidth - (header?.centre.offsetWidth ?? 0)) / 2 -
      Number.parseFloat(getComputedStyle(trailing).marginInlineEnd),
  });
  const [visible, setVisible] = useState(false);
  const visibleChosenSinceMountRef = useRef(false);
  function chooseVisible(next: SetStateAction<boolean>) {
    visibleChosenSinceMountRef.current = true;
    setVisible(next);
  }
  const readsDockState = typeof bridge.terminal?.getDockState === 'function';
  const [readSettled, setReadSettled] = useState(false);
  const restoreSettled = !readsDockState || readSettled;
  const homeShown = useSyncExternalStore(subscribeAppliedWindowView, () => mainShowsHome(home));
  const [homeShownOnce, setHomeShownOnce] = useState(homeShown);
  if (homeShown && !homeShownOnce) setHomeShownOnce(true);
  const sessionsHostReadsHome = !readsDockState || homeShownOnce || readSettled;
  const restoreGateRef = useRef(makeRestoreVisibilityGate(false));
  const [tree, setTree] = useState<DockNode>(DEFAULT_DOCK_TREE);
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const terminalAvailable = useTerminalAvailable(bridge);
  const [terminalVisible, setTerminalVisible] = useState(false);
  const terminalVisibleChosenSinceMountRef = useRef(false);
  function chooseTerminalVisible(next: SetStateAction<boolean>) {
    terminalVisibleChosenSinceMountRef.current = true;
    setTerminalVisible(next);
  }
  const terminalRestoreGateRef = useRef(makeRestoreVisibilityGate(false));
  const terminalRestoreRevealRef = useRef(false);
  const [terminalRestoreRevealNonce, setTerminalRestoreRevealNonce] = useState(0);
  const terminalShown = terminalAvailable && terminalVisible;
  const [terminalContainer, setTerminalContainer] = useState<HTMLDivElement | null>(null);
  const [terminalLaunch, setTerminalLaunch] = useState<TerminalLaunchIntent | null>(null);
  const launchNonceRef = useRef(0);
  const terminalHostLeaving = useRef(false);
  // STOP: a layout Effect, so the flag flips before the terminal dock's passive cleanups read it (TerminalPanel keeps its shell running while its Home is left in-app).
  useLayoutEffect(() => {
    terminalHostLeaving.current = false;
    return () => {
      terminalHostLeaving.current = true;
    };
  }, []);
  const terminalPlacement = dockTerminalPlacement(tree);
  const installedClis = useInstalledClis();
  const chatLaunches = useAgentThreadLaunches(true, () => chooseVisible(true));
  useBrainListRefreshOnAgentTurns();
  const toggleVisible = useEffectEvent(() => chooseVisible((shown) => !shown));
  useEffect(() => subscribeLocalMenuAction(['toggle-agent-panel'], () => toggleVisible()), []);
  const toggleTerminal = useEffectEvent(() => chooseTerminalVisible((shown) => !shown));
  const showTerminal = useEffectEvent(() => chooseTerminalVisible(true));
  useEffect(() => {
    if (!terminalAvailable) return;
    return subscribeLocalMenuAction(['toggle-terminal', 'new-terminal'], (action) => {
      if (action === 'toggle-terminal') toggleTerminal();
      else showTerminal();
    });
  }, [terminalAvailable]);
  useEffect(() => {
    if (!terminalAvailable) return;
    return subscribeToTerminalLaunchRequests((request) => {
      showTerminal();
      launchNonceRef.current += 1;
      setTerminalLaunch(terminalLaunchIntent(request, launchNonceRef.current));
    });
  }, [terminalAvailable]);
  useEffect(() => {
    if (!terminalAvailable) return;
    function handleKeyDown(event: KeyboardEvent) {
      if (!matchesRendererShortcut(event, 'toggle-terminal-panel', true)) return;
      if (isOverlayLayerOpen()) return;
      event.preventDefault();
      toggleTerminal();
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [terminalAvailable]);
  const pendingPreferredSessionsRef = useRef(0);
  function drainPendingPreferredSessions() {
    while (pendingPreferredSessionsRef.current > 0) {
      if (!requestPreferredSession()) return;
      pendingPreferredSessionsRef.current -= 1;
    }
  }
  const launchPreferredSession = useEffectEvent(() => {
    if (!requestPreferredSession()) pendingPreferredSessionsRef.current += 1;
  });
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (!matchesRendererShortcut(event, 'new-terminal-tab', true)) return;
      if (isOverlayLayerOpen()) return;
      event.preventDefault();
      launchPreferredSession();
    }
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, []);
  useEffect(() => {
    if (terminalRestoreRevealRef.current) {
      terminalRestoreRevealRef.current = false;
      return;
    }
    if (terminalVisible) recordTerminalOpened();
  }, [terminalVisible]);
  useEffect(() => {
    noteRestoreVisibilityLevel(terminalRestoreGateRef, terminalVisible);
    if (!terminalAvailable || !restoreSettled || !homeShown) return;
    if (!consumeRestoreVisibilityGate(terminalRestoreGateRef)) return;
    bridge.editor.notifyViewMenuStateChanged({
      terminalVisible: terminalShown,
      wideIntent: { terminalVisible },
    });
  }, [bridge, terminalAvailable, terminalShown, terminalVisible, restoreSettled, homeShown]);
  useEffect(() => {
    if (!readsDockState) return;
    let cancelled = false;
    let abandoned = false;
    const restoreDeadline = window.setTimeout(() => {
      abandoned = true;
      stopWaiting();
      armRestoreVisibilityGate(restoreGateRef);
      armRestoreVisibilityGate(terminalRestoreGateRef);
      console.warn(
        `[dock] Home dock-state restore exceeded its ${RESTORE_SETTLE_TIMEOUT_MS}ms bound; the agents panel and terminal start closed, a read that still lands reveals nothing, and each unrestored level is withheld from the view menu and the dock record until it changes`,
      );
      setReadSettled(true);
    }, RESTORE_SETTLE_TIMEOUT_MS);
    const stopWaiting = afterMainShowsHome(home, () => {
      void bridge.terminal
        .getDockState()
        .then((state) => {
          if (cancelled || abandoned) return;
          if (!visibleChosenSinceMountRef.current) setVisible(state.agentPanelVisible);
          if (!state.terminalVisible || terminalVisibleChosenSinceMountRef.current) return;
          terminalRestoreRevealRef.current = true;
          setTerminalRestoreRevealNonce((nonce) => nonce + 1);
          setTerminalVisible(true);
        })
        .catch((err) => {
          if (cancelled) return;
          if (!abandoned) {
            armRestoreVisibilityGate(restoreGateRef);
            armRestoreVisibilityGate(terminalRestoreGateRef);
          }
          console.error(
            '[dock] Home dock-state restore failed; the agents panel and terminal start closed and each unrestored level is withheld from the view menu and the dock record until it changes:',
            err,
          );
        })
        .finally(() => {
          window.clearTimeout(restoreDeadline);
          if (!cancelled) setReadSettled(true);
        });
    });
    return () => {
      cancelled = true;
      abandoned = true;
      window.clearTimeout(restoreDeadline);
      stopWaiting();
      resetRestoreVisibilityGate(restoreGateRef);
      resetRestoreVisibilityGate(terminalRestoreGateRef);
    };
  }, [bridge, readsDockState, home]);
  useEffect(() => {
    noteRestoreVisibilityLevel(restoreGateRef, visible);
    if (!restoreSettled || !homeShown) return;
    if (!consumeRestoreVisibilityGate(restoreGateRef)) return;
    bridge.editor.notifyViewMenuStateChanged({
      agentPanelVisible: visible,
      wideIntent: { agentPanelVisible: visible },
    });
  }, [bridge, visible, restoreSettled, homeShown]);
  return (
    <>
      {header &&
        createPortal(
          <HeaderHomePaneButtons
            agents={{
              pressed: visible,
              onPress: () => chooseVisible((shown) => !shown),
              shortcutId: 'toggle-agent-panel',
            }}
            terminal={
              terminalAvailable
                ? {
                    pressed: terminalShown,
                    onPress: () => chooseTerminalVisible((shown) => !shown),
                  }
                : null
            }
            compact={compact}
          />,
          header.paneSlot,
        )}
      <Suspense fallback={null}>
        <LazyAgentThreadClientBinder />
      </Suspense>
      <DockWorkspace
        tree={tree}
        visible={{ editor: true, agents: visible, terminal: terminalShown }}
        units={{
          editor: (
            <TerminalLaunchProvider
              value={terminalAvailable ? desktopTerminalLaunch(bridge, installedClis) : null}
            >
              {page}
            </TerminalLaunchProvider>
          ),
          agents: <AgentsPanelMount ref={setContainer} shown={visible} />,
          terminal: terminalAvailable ? (
            <TerminalPaneMount
              ref={setTerminalContainer}
              placement={terminalPlacement}
              shown={terminalShown}
            />
          ) : null,
        }}
        gap={PANE_CARD_GAP_PX}
        minExtent={dockPaneMinExtent}
        paneLabel={(pane) => t(PANE_LABEL[pane])}
        onTreeChange={setTree}
      />
      {sessionsHostReadsHome && (
        <Suspense fallback={null}>
          <LazySessionsHost
            surface="agents-panel"
            bridge={bridge}
            terminalCapable={terminalAvailable}
            visible={visible}
            onVisibleChange={chooseVisible}
            agentsVisibilityRestoreSettled={restoreSettled}
            dockOrderRestoreHold={!homeShownOnce}
            chatLaunches={chatLaunches}
            installedClis={installedClis}
            container={container}
            isShowing={visible}
            onPreferredSessionHostReady={drainPendingPreferredSessions}
            onRequestEditorFocus={focusPage}
          />
        </Suspense>
      )}
      {terminalAvailable && homeShownOnce && (
        <TerminalHostLeavingContext value={terminalHostLeaving}>
          <Suspense fallback={null}>
            <LazySessionsHost
              surface="terminal-dock"
              bridge={bridge}
              terminalCapable
              terminalPlacement={terminalPlacement}
              visible={terminalShown}
              terminalRestoreRevealNonce={terminalRestoreRevealNonce}
              onVisibleChange={chooseTerminalVisible}
              launch={terminalLaunch}
              installedClis={installedClis}
              container={terminalContainer}
              isShowing={terminalShown}
              onPreferredSessionHostReady={drainPendingPreferredSessions}
              onRequestEditorFocus={focusPage}
            />
          </Suspense>
        </TerminalHostLeavingContext>
      )}
    </>
  );
}
