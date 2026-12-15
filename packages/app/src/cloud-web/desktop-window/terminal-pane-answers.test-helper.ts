import type { TerminalScratchNote } from '@inkeep/openknowledge-core';
import type {
  OkDesktopBridge,
  OkPtyData,
  OkPtyExit,
  OkPtyListEntry,
} from '@inkeep/openknowledge-core/desktop-bridge';

type Terminal = OkDesktopBridge['terminal'];

interface LiveShell {
  replay: string;
  started: boolean;
  size: TerminalSize;
}

export interface TerminalSize {
  readonly cols: number;
  readonly rows: number;
}

export function liveTerminalPaneAnswers(
  options: { readonly clis?: boolean; readonly scratchNote?: TerminalScratchNote } = {},
) {
  const shells = new Map<string, LiveShell>();
  const dataListeners = new Set<(message: OkPtyData) => void>();
  const exitListeners = new Set<(message: OkPtyExit) => void>();
  const requests = {
    create: [] as Parameters<Terminal['create']>[0][],
    start: [] as string[],
    adopt: [] as string[],
    kill: [] as string[],
    input: [] as (readonly [string, string])[],
    drain: [] as (readonly [string, number])[],
  };
  let heldAdopt: PromiseWithResolvers<void> | null = null;
  const shellOf = (ptyId: string): LiveShell => {
    const shell = shells.get(ptyId);
    if (shell === undefined) throw new Error(`No shell runs as ${ptyId}`);
    return shell;
  };
  const terminal: Terminal = {
    ...terminalPaneAnswers(),
    create: async (request) => {
      requests.create.push(request);
      const ptyId = `live-terminal-${requests.create.length}`;
      shells.set(ptyId, {
        replay: '',
        started: false,
        size: { cols: request.cols, rows: request.rows },
      });
      return { ok: true, ptyId, folder: '/brain' };
    },
    start: async (ptyId) => {
      requests.start.push(ptyId);
      const shell = shells.get(ptyId);
      if (shell === undefined) return { ok: false, reason: 'unknown-session' };
      shell.started = true;
      return { ok: true, replay: shell.replay, ...shell.size, shellFamily: 'posix' };
    },
    adopt: async (ptyId) => {
      requests.adopt.push(ptyId);
      if (heldAdopt !== null) await heldAdopt.promise;
      const shell = shells.get(ptyId);
      if (shell === undefined || !shell.started) return { ok: false, reason: 'unknown-session' };
      return { ok: true, replay: shell.replay, ...shell.size, shellFamily: 'posix' };
    },
    list: async () =>
      [...shells]
        .filter(([, shell]) => shell.started)
        .map(([ptyId]) => ({ ptyId, customLabel: null, ordinal: null, folder: '/brain' })),
    input: (ptyId, data) => {
      requests.input.push([ptyId, data]);
    },
    resize: (ptyId, cols, rows) => {
      const shell = shells.get(ptyId);
      if (shell !== undefined) shell.size = { cols, rows };
    },
    drain: (ptyId, bytes) => {
      requests.drain.push([ptyId, bytes]);
    },
    kill: async (ptyId) => {
      requests.kill.push(ptyId);
      shells.delete(ptyId);
    },
    onData: (listener) => {
      dataListeners.add(listener);
      return () => {
        dataListeners.delete(listener);
      };
    },
    onExit: (listener) => {
      exitListeners.add(listener);
      return () => {
        exitListeners.delete(listener);
      };
    },
    ...(options.clis ? installedClaude(options.scratchNote) : {}),
  };
  return {
    terminal,
    requests,
    print(ptyId: string, data: string) {
      shellOf(ptyId).replay += data;
      for (const listener of dataListeners) listener({ ptyId, data });
    },
    size(ptyId: string): TerminalSize {
      return shellOf(ptyId).size;
    },
    exitShell(ptyId: string, exitCode: number) {
      shells.delete(ptyId);
      for (const listener of exitListeners) listener({ ptyId, exitCode, signal: null });
    },
    holdAdopt() {
      const held = Promise.withResolvers<void>();
      heldAdopt = held;
      return () => {
        if (heldAdopt === held) heldAdopt = null;
        held.resolve();
      };
    },
  };
}

export function trackedTerminalPaneAnswers(
  options: {
    readonly dockState?: Terminal['getDockState'];
    readonly clis?: boolean;
    readonly survivors?: readonly OkPtyListEntry[];
    readonly scratchNote?: TerminalScratchNote;
  } = {},
) {
  const create: Parameters<Terminal['create']>[0][] = [];
  const start: string[] = [];
  const adopt: string[] = [];
  const dockState: Parameters<Terminal['setDockState']>[0][] = [];
  const meta: Parameters<Terminal['setMeta']>[] = [];
  const requests = { create, start, adopt, dockState, meta, dockReads: 0 };
  const defaults = terminalPaneAnswers();
  const terminal: Terminal = {
    ...defaults,
    create: async (request) => {
      requests.create.push(request);
      return { ok: true, ptyId: `pane-terminal-${requests.create.length}`, folder: '/brain' };
    },
    start: async (id) => {
      requests.start.push(id);
      return defaults.start(id);
    },
    adopt: async (id, adoptOptions) => {
      requests.adopt.push(id);
      return options.survivors === undefined
        ? defaults.adopt(id, adoptOptions)
        : { ok: true, replay: '$ ', cols: 80, rows: 24, shellFamily: 'posix' };
    },
    list: async () => [...(options.survivors ?? [])],
    setMeta: (ptyId, update) => {
      requests.meta.push([ptyId, update]);
    },
    getDockState: () => {
      requests.dockReads += 1;
      return (options.dockState ?? defaults.getDockState)();
    },
    setDockState: async (state) => {
      requests.dockState.push(state);
      return { ok: true };
    },
    ...(options.clis ? installedClaude(options.scratchNote) : {}),
  };
  return { terminal, requests };
}

function installedClaude(
  scratchNote?: TerminalScratchNote,
): Pick<Terminal, 'claudePreflight' | 'cliPreflight' | 'cliInstalledMap'> {
  return {
    claudePreflight: async () => ({ claude: 'present', ...scratchNoteAnswer(scratchNote) }),
    cliPreflight: async () => ({ onPath: 'present', ...scratchNoteAnswer(scratchNote) }),
    cliInstalledMap: async () => ({ claude: true }),
  };
}

function scratchNoteAnswer(scratchNote: TerminalScratchNote | undefined) {
  return scratchNote === undefined ? {} : { scratchNote };
}

export function terminalPaneAnswers(): OkDesktopBridge['terminal'] {
  const unavailable = () =>
    Promise.reject(new Error('This terminal answer does not run an agent command'));
  return {
    create: async () => ({ ok: true, ptyId: 'corner-terminal', folder: '/brain' }),
    start: async () => ({ ok: true, replay: '$ ', cols: 80, rows: 24, shellFamily: 'posix' }),
    adopt: unavailable,
    list: async () => [],
    input: () => {},
    resize: () => {},
    drain: () => {},
    kill: async () => {},
    setMeta: () => {},
    setOrder: () => {},
    getDockState: async () => ({
      terminalVisible: false,
      agentPanelVisible: false,
      placement: 'bottom',
    }),
    setDockState: async () => ({ ok: true }),
    setLayout: async () => ({ ok: true }),
    onData: () => () => {},
    onExit: () => () => {},
    onNotice: () => () => {},
    claudePreflight: unavailable,
    cliPreflight: unavailable,
    cliInstalledMap: async () => ({}),
    windowsShells: async () => ({ shells: [] }),
  };
}
