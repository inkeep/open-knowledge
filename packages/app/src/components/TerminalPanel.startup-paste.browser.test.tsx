import {
  CLI_NAME,
  startupInjectionFor,
  type TerminalCli,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ClaudeReadiness, OkDesktopBridge, OkPtyData } from '@/lib/desktop-bridge-types';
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

function makeWindowsBridge(startReplay = '') {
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
    start: vi.fn(async (_id: string) => ({ ok: true as const, replay: startReplay })),
    onData: vi.fn((cb: (m: OkPtyData) => void) => {
      dataSubs.push(cb);
      return vi.fn(() => {});
    }),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => WIRED),
    cliPreflight: vi.fn(async (_cli: TerminalCli) => ({ onPath: 'present' as const })),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      config: { e2eSmoke: false },
      platform: 'win32',
      cliCommandName: CLI_NAME,
    } as unknown as OkDesktopBridge,
    terminal,
    emitOutput: (data: string) =>
      act(() => {
        for (const f of dataSubs) f({ ptyId: 'pty-1', data });
      }),
  };
}

const { TerminalPanel, STAGE_PASTE_CAP_MS } = await import('./TerminalPanel');

const windowsClaude = startupInjectionFor('claude', 'win32');
if (windowsClaude === undefined) throw new Error('expected a Windows startup injection for claude');
const { capMs, settleMs } = windowsClaude;

const PROMPT = 'review the plan\nthen list the open questions';
const STAGED_PROMPT = '\x1b[200~review the plan\nthen list the open questions\x1b[201~';
const SHELL_BANNER = 'Claude Code starting\r\n';

function advance(ms: number) {
  return act(() => vi.advanceTimersByTimeAsync(ms));
}

function runningPanel(): Element | null {
  return document.querySelector('[data-terminal-status="running"]');
}

async function untilStartResolved(start: ReturnType<typeof vi.fn>): Promise<void> {
  for (let flush = 0; flush < 20 && runningPanel() === null; flush++) await advance(0);
  expect(runningPanel()).not.toBeNull();
  expect(start).toHaveBeenCalledWith('pty-1');
}

describe('startup paste fallbacks count from the session first PTY output', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  test('a Windows Claude prompt waits out a slow host boot, then pastes capMs after the first output', async () => {
    const { bridge, terminal, emitOutput } = makeWindowsBridge();
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: PROMPT, cli: 'claude', nonce: 1 }} />,
    );
    await untilStartResolved(terminal.start);

    await advance(capMs + settleMs);
    expect(terminal.input).not.toHaveBeenCalled();

    emitOutput(SHELL_BANNER);
    await advance(capMs - 1);
    expect(terminal.input).not.toHaveBeenCalled();
    await advance(1);
    expect(terminal.input.mock.calls).toEqual([['pty-1', STAGED_PROMPT]]);
  });

  test('a Windows Claude prompt pastes settleMs after the CLI enables bracketed paste, once', async () => {
    const { bridge, terminal, emitOutput } = makeWindowsBridge();
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: PROMPT, cli: 'claude', nonce: 1 }} />,
    );
    await untilStartResolved(terminal.start);

    await advance(capMs);
    expect(terminal.input).not.toHaveBeenCalled();

    emitOutput(SHELL_BANNER);
    await advance(settleMs);
    emitOutput('\x1b[?2004h');
    await advance(settleMs - 1);
    expect(terminal.input).not.toHaveBeenCalled();
    await advance(1);
    expect(terminal.input.mock.calls).toEqual([['pty-1', STAGED_PROMPT]]);

    await advance(capMs);
    expect(terminal.input.mock.calls).toEqual([['pty-1', STAGED_PROMPT]]);
  });

  test('a staged paste also waits for the first output before its cap starts', async () => {
    const { bridge, terminal, emitOutput } = makeWindowsBridge();
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: 'work on @notes.md\n\n' }}
      />,
    );
    await untilStartResolved(terminal.start);

    await advance(STAGE_PASTE_CAP_MS + settleMs);
    expect(terminal.input).not.toHaveBeenCalled();

    emitOutput(SHELL_BANNER);
    await advance(STAGE_PASTE_CAP_MS - 1);
    expect(terminal.input).not.toHaveBeenCalled();
    await advance(1);
    expect(terminal.input.mock.calls).toEqual([['pty-1', 'work on @notes.md\n\n']]);
  });

  test('output replayed by start() is the first output, so the cap counts from start', async () => {
    const { bridge, terminal } = makeWindowsBridge(SHELL_BANNER);
    renderWithI18n(
      <TerminalPanel bridge={bridge} launch={{ prompt: PROMPT, cli: 'claude', nonce: 1 }} />,
    );
    await untilStartResolved(terminal.start);

    await advance(capMs - 1);
    expect(terminal.input).not.toHaveBeenCalled();
    await advance(1);
    expect(terminal.input.mock.calls).toEqual([['pty-1', STAGED_PROMPT]]);
  });
});
