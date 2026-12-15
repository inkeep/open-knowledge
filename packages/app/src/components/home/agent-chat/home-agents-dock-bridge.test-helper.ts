import type {
  OkDesktopBridge,
  OkEditorViewMenuStateSnapshot,
  OkTerminalDockState,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type PlaceRef, PlaceRefSchema } from '@inkeep/openknowledge-core/names';
import { type WindowView, WindowViewSchema } from '@inkeep/openknowledge-core/shell-bridge';
import { act } from '@testing-library/react';
import { vi } from 'vitest';
import { noteAppliedReport } from '@/lib/applied-window-report';

interface DesktopWindowDockMemory {
  terminalVisible?: boolean;
  agentPanelVisible?: boolean;
  agents?: { order: string[]; activeKey: string | null };
}

type MainView = 'home' | 'workspaceHome' | 'otherWorkspaceHome' | 'brain' | 'settings';

type HomeView = Extract<MainView, 'home' | 'workspaceHome' | 'otherWorkspaceHome'>;

const HOME_DOCK_ACCOUNT = {
  server: 'https://cloud.home-agents-dock.test',
  accountId: 'acct-home-dock',
};

export const HOME_PLACES: Record<HomeView, PlaceRef> = {
  home: { host: 'device' },
  workspaceHome: PlaceRefSchema.parse({
    host: 'cloud',
    account: HOME_DOCK_ACCOUNT,
    workspaceId: 'ws-home-dock',
  }),
  otherWorkspaceHome: PlaceRefSchema.parse({
    host: 'cloud',
    account: HOME_DOCK_ACCOUNT,
    workspaceId: 'ws-other-home-dock',
  }),
};

export const MAIN_VIEWS: Record<MainView, WindowView> = {
  home: WindowViewSchema.parse({ kind: 'home', place: HOME_PLACES.home }),
  workspaceHome: WindowViewSchema.parse({ kind: 'home', place: HOME_PLACES.workspaceHome }),
  otherWorkspaceHome: WindowViewSchema.parse({
    kind: 'home',
    place: HOME_PLACES.otherWorkspaceHome,
  }),
  brain: WindowViewSchema.parse({
    kind: 'brain',
    brain: { host: 'device', brainId: '3f2504e0-4f89-41d3-9a0c-0305e82c3301' },
    name: null,
  }),
  settings: WindowViewSchema.parse({ kind: 'other', place: null, settings: true }),
};

export interface DesktopWindowFake {
  readonly dockMemory: Record<MainView, DesktopWindowDockMemory>;
  readonly viewMenu: Partial<OkEditorViewMenuStateSnapshot>;
  reportView(view: MainView): void;
  answerDockReads(): Promise<void>;
  failDockReads(): Promise<void>;
}

export function installDesktopWindowBridge(
  options: { readonly terminal?: OkDesktopBridge['terminal'] } = {},
): DesktopWindowFake {
  let mainView: MainView = 'home';
  const viewMenu: Partial<OkEditorViewMenuStateSnapshot> = {};
  const dockMemory: Record<MainView, DesktopWindowDockMemory> = {
    home: {},
    workspaceHome: {},
    otherWorkspaceHome: {},
    brain: {},
    settings: {},
  };
  let pendingDockReads: Array<{ answer: () => void; fail: (error: Error) => void }> = [];
  const editor = {
    notifyViewMenuStateChanged: (state) => {
      const { wideIntent: _wideIntent, ...shownState } = state;
      Object.assign(viewMenu, shownState);
      if (state.wideIntent?.terminalVisible !== undefined) {
        dockMemory[mainView].terminalVisible = state.wideIntent.terminalVisible;
      }
      if (state.wideIntent?.agentPanelVisible !== undefined) {
        dockMemory[mainView].agentPanelVisible = state.wideIntent.agentPanelVisible;
      }
    },
  } satisfies Pick<OkDesktopBridge['editor'], 'notifyViewMenuStateChanged'>;
  const terminal = {
    ...options.terminal,
    getDockState: () => {
      const memory = dockMemory[mainView];
      const served: OkTerminalDockState = {
        terminalVisible: memory.terminalVisible ?? false,
        agentPanelVisible: memory.agentPanelVisible ?? false,
        agents: memory.agents,
      };
      return new Promise<OkTerminalDockState>((resolve, reject) => {
        pendingDockReads.push({ answer: () => resolve(served), fail: reject });
      });
    },
    setDockState: async (request) => {
      if (request.surface === 'agents') {
        dockMemory[mainView].agents = { order: [...request.order], activeKey: request.activeKey };
      }
      return { ok: true };
    },
  } satisfies Partial<OkDesktopBridge['terminal']>;
  vi.stubGlobal('okDesktop', {
    agents: {},
    windowKind: 'main',
    platform: 'darwin',
    config: { ptyAvailable: options.terminal !== undefined, homeDirectory: '/Users/ada' },
    editor,
    terminal,
  });
  const reportView = (view: MainView) => {
    mainView = view;
    act(() => noteAppliedReport(MAIN_VIEWS[view]));
  };
  reportView('home');
  const settleDockReads = async (settle: (read: (typeof pendingDockReads)[number]) => void) => {
    const reads = pendingDockReads;
    pendingDockReads = [];
    await act(async () => {
      for (const read of reads) settle(read);
    });
  };
  return {
    dockMemory,
    viewMenu,
    reportView,
    answerDockReads: () => settleDockReads((read) => read.answer()),
    failDockReads: () => settleDockReads((read) => read.fail(new Error('dock-state ipc failed'))),
  };
}
