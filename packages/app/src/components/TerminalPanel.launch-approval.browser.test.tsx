import {
  buildStartupInjectionBytes,
  CLI_NAME,
  startupInjectionFor,
  type TerminalCli,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  ClaudeReadiness,
  CliReadiness,
  OkDesktopBridge,
  OkPtyData,
} from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  options: Record<string, unknown>;
  hasSelection = vi.fn(() => false);
  getSelection = vi.fn(() => '');
  clearSelection = vi.fn(() => {});
  open = vi.fn(() => {});
  focus = vi.fn(() => {});
  dispose = vi.fn(() => {});
  paste = vi.fn((_data: string) => {});
  write = vi.fn((_data: string, cb?: () => void) => {
    cb?.();
  });
  loadAddon = vi.fn(() => {});
  onData = vi.fn((_cb: (d: string) => void) => ({ dispose() {} }));
  onTitleChange = vi.fn((_cb: (title: string) => void) => ({ dispose() {} }));
  attachCustomKeyEventHandler = vi.fn((_h: (e: KeyboardEvent) => boolean) => {});
  attachCustomWheelEventHandler = vi.fn(() => {});
  registerLinkProvider = vi.fn(() => ({ dispose() {} }));
  get buffer() {
    return { active: { getLine: () => ({ translateToString: () => '' }) } };
  }
  constructor(options: Record<string, unknown>) {
    this.options = options;
  }
}

class MockResizeObserver {
  observe = vi.fn(() => {});
  unobserve = vi.fn(() => {});
  disconnect = vi.fn(() => {});
}

vi.doMock('@xterm/xterm', async (importOriginal) => {
  const actualXterm = await importOriginal<object>();
  return { ...actualXterm, Terminal: MockTerminal };
});
vi.doMock('@xterm/addon-fit', async (importOriginal) => {
  const actualFit = await importOriginal<object>();
  return { ...actualFit, FitAddon: MockFitAddon };
});
vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actualWebgl = await importOriginal<object>();
  return { ...actualWebgl, WebglAddon: MockWebglAddon };
});
vi.doMock('@xterm/addon-web-links', async (importOriginal) => {
  const actualWebLinks = await importOriginal<object>();
  return { ...actualWebLinks, WebLinksAddon: MockWebLinksAddon };
});
vi.doMock('@xterm/addon-unicode11', async (importOriginal) => {
  const actualUnicode11 = await importOriginal<object>();
  return { ...actualUnicode11, Unicode11Addon: MockUnicode11Addon };
});

const WIRED: ClaudeReadiness = {
  claude: 'present',
  mcpPreApprovable: true,
  mcpServerName: 'openknowledge',
};
const WIRED_GLOBAL_ONLY: ClaudeReadiness = {
  claude: 'present',
  mcpPreApprovable: false,
  mcpServerName: 'openknowledge',
};
const CODEX_ON_PATH: CliReadiness = { onPath: 'present' };

function makeBridge(
  preflight: ClaudeReadiness,
  cliReadiness: CliReadiness,
  platform: OkDesktopBridge['platform'] = 'darwin',
) {
  const dataSubs: Array<(m: OkPtyData) => void> = [];
  const terminal = {
    create: vi.fn(
      async (_opts: {
        cols: number;
        rows: number;
        launchCommand?: string | TerminalLaunchCommand;
        launchCli?: TerminalCli;
      }) => ({ ok: true as const, ptyId: 'pty-1' }),
    ),
    input: vi.fn((_id: string, _d: string) => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    adopt: vi.fn(async () => ({ ok: true as const, replay: '' })),
    start: vi.fn(async () => ({ ok: true as const, replay: '' })),
    onData: vi.fn((cb: (m: OkPtyData) => void) => {
      dataSubs.push(cb);
      return vi.fn(() => {});
    }),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => preflight),
    cliPreflight: vi.fn(async (_cli: TerminalCli) => cliReadiness),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      config: { e2eSmoke: false },
      platform,
      cliCommandName: CLI_NAME,
    } as unknown as OkDesktopBridge,
    terminal,
    pushData: (m: OkPtyData) => {
      for (const f of dataSubs) f(m);
    },
  };
}

const { TerminalPanel } = await import('./TerminalPanel');

function advance(ms: number) {
  return act(() => vi.advanceTimersByTimeAsync(ms));
}

function bakedLaunch(
  createMock: ReturnType<typeof vi.fn>,
): string | TerminalLaunchCommand | undefined {
  const last = createMock.mock.calls.at(-1)?.[0] as
    | { launchCommand?: string | TerminalLaunchCommand }
    | undefined;
  return last?.launchCommand;
}

function bakedArgv(createMock: ReturnType<typeof vi.fn>): string | readonly string[] | undefined {
  const launch = bakedLaunch(createMock);
  return typeof launch === 'object' ? [launch.executable, ...launch.args] : launch;
}

describe('terminal launches approve no OpenKnowledge tool', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  test('Windows launches Codex with no approval override', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED, CODEX_ON_PATH, 'win32');
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: 'review this', cli: 'codex', nonce: 1 }} />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toEqual({ executable: 'codex', args: [] });
    await waitFor(() =>
      expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
    );
    pushData({ ptyId: 'pty-1', data: '\x1b[?2004h' });
    const submittedBytes = buildStartupInjectionBytes('codex', 'review this', 'win32');
    expect(submittedBytes).not.toBeNull();
    const timing = startupInjectionFor('codex', 'win32');
    if (timing === undefined) throw new Error('expected a startup injection for codex on win32');
    await advance(timing.settleMs);
    await waitFor(() =>
      expect(terminal.input).toHaveBeenCalledWith('pty-1', submittedBytes?.slice(0, -1)),
    );
    expect(terminal.input).not.toHaveBeenCalledWith('pty-1', submittedBytes);
    expect(await screen.findByTestId('terminal-manual-submit-notice-banner')).toBeTruthy();
  });

  test('a macOS or Linux Codex launch carries no approval override', async () => {
    const { bridge, terminal } = makeBridge(WIRED, CODEX_ON_PATH);
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['codex', 'hi']);
  });

  test('global-only: a bare launch, and no brain server trust is claimed', async () => {
    const { bridge, terminal } = makeBridge(WIRED_GLOBAL_ONLY, { onPath: 'present' });
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    const baked = bakedArgv(terminal.create);
    expect(baked).toEqual(['claude', 'hi']);
    expect(String(baked)).not.toContain('enabledMcpjsonServers');
  });
});
