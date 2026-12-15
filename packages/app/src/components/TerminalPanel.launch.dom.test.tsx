import {
  buildStartupInjectionBytes,
  CLI_NAME,
  startupInjectionFor,
  type TerminalCli,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  ClaudeReadiness,
  CliReadiness,
  OkDesktopBridge,
  OkPtyData,
  OkPtyNotice,
} from '@/lib/desktop-bridge-types';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

let lastTerm: MockTerminal | null = null;

class MockTerminal {
  cols = 80;
  rows = 24;
  unicode = { activeVersion: '6' };
  modes = { bracketedPasteMode: false, mouseTrackingMode: 'none' as string };
  onDataCb: ((d: string) => void) | null = null;
  keyHandler: ((e: KeyboardEvent) => boolean) | null = null;
  options: Record<string, unknown>;
  selection = '';
  hasSelection = vi.fn(() => this.selection.length > 0);
  getSelection = vi.fn(() => this.selection);
  clearSelection = vi.fn(() => {
    this.selection = '';
  });
  resize = vi.fn((cols: number, rows: number) => {
    this.cols = cols;
    this.rows = rows;
  });
  open = vi.fn(() => {});
  focus = vi.fn(() => {});
  dispose = vi.fn(() => {});
  paste = vi.fn((_data: string) => {});
  write = vi.fn((_data: string, cb?: () => void) => {
    cb?.();
  });
  loadAddon = vi.fn(() => {});
  onData = vi.fn((cb: (d: string) => void) => {
    this.onDataCb = cb;
    return { dispose() {} };
  });
  onTitleChange = vi.fn((_cb: (title: string) => void) => ({ dispose() {} }));
  attachCustomKeyEventHandler = vi.fn((h: (e: KeyboardEvent) => boolean) => {
    this.keyHandler = h;
  });
  attachCustomWheelEventHandler = vi.fn(() => {});
  registerLinkProvider = vi.fn(() => ({ dispose() {} }));
  get buffer() {
    return { active: { getLine: () => ({ translateToString: () => '' }) } };
  }
  constructor(options: Record<string, unknown>) {
    this.options = options;
    lastTerm = this;
  }
}

class MockResizeObserver {
  observe = vi.fn(() => {});
  unobserve = vi.fn(() => {});
  disconnect = vi.fn(() => {});
}

vi.doMock('@xterm/xterm', () => ({ Terminal: MockTerminal }));
vi.doMock('@xterm/addon-fit', () => ({ FitAddon: MockFitAddon }));
vi.doMock('@xterm/addon-webgl', () => ({ WebglAddon: MockWebglAddon }));
vi.doMock('@xterm/addon-web-links', () => ({ WebLinksAddon: MockWebLinksAddon }));
vi.doMock('@xterm/addon-unicode11', () => ({ Unicode11Addon: MockUnicode11Addon }));
vi.doMock('@xterm/xterm/css/xterm.css', () => ({}));

const WIRED: ClaudeReadiness = {
  claude: 'present',
  mcpPreApprovable: true,
  mcpServerName: 'open-knowledge',
};
const WIRED_FOREIGN_PROJECT: ClaudeReadiness = {
  claude: 'present',
  mcpPreApprovable: false,
};
const ON_PATH: CliReadiness = { onPath: 'present' };

function makeBridge(
  preflight: ClaudeReadiness = WIRED,
  cliReadiness: CliReadiness = ON_PATH,
  platform: OkDesktopBridge['platform'] = 'darwin',
  cliCommandName: string | null = CLI_NAME,
) {
  const dataSubs: Array<(m: OkPtyData) => void> = [];
  const noticeSubs: Array<(m: OkPtyNotice) => void> = [];
  const terminal = {
    create: vi.fn(
      async (_opts: {
        cols: number;
        rows: number;
        launchCommand?: string | TerminalLaunchCommand;
        launchCli?: TerminalCli;
      }) => ({
        ok: true as const,
        ptyId: 'pty-1',
      }),
    ),
    input: vi.fn((_id: string, _d: string) => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    adopt: vi.fn(
      async (): Promise<
        { ok: true; replay: string; cols: number; rows: number } | { ok: false; reason: string }
      > => ({
        ok: true,
        replay: '',
        cols: 80,
        rows: 24,
      }),
    ),
    start: vi.fn(
      async (): Promise<
        { ok: true; replay: string; cols: number; rows: number } | { ok: false; reason: string }
      > => ({
        ok: true,
        replay: '',
        cols: 80,
        rows: 24,
      }),
    ),
    onData: vi.fn((cb: (m: OkPtyData) => void) => {
      dataSubs.push(cb);
      return vi.fn(() => {});
    }),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn((cb: (m: OkPtyNotice) => void) => {
      noticeSubs.push(cb);
      return vi.fn(() => {});
    }),
    claudePreflight: vi.fn(async () => preflight),
    cliPreflight: vi.fn(async (_cli: TerminalCli) => cliReadiness),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      config: { e2eSmoke: false },
      platform,
      cliCommandName,
    } as unknown as OkDesktopBridge,
    terminal,
    pushData: (m: OkPtyData) => {
      for (const f of dataSubs) f(m);
    },
    pushNotice: (m: OkPtyNotice) => {
      for (const f of noticeSubs) f(m);
    },
  };
}

const { TerminalPanel, STAGE_PASTE_CAP_MS, STAGE_PASTE_SETTLE_MS } = await import(
  './TerminalPanel'
);
const { isBracketedPasteEnabled } = await import('./handoff/terminal-paste-mode');

function advance(ms: number) {
  return act(() => vi.advanceTimersByTimeAsync(ms));
}

function injectionTiming(cli: TerminalCli, platform: OkDesktopBridge['platform']) {
  const timing = startupInjectionFor(cli, platform);
  if (timing === undefined)
    throw new Error(`expected a startup injection for ${cli} on ${platform}`);
  return timing;
}

async function waitForRunning() {
  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
}

function bakedLaunch(
  createMock: ReturnType<typeof vi.fn>,
): string | TerminalLaunchCommand | undefined {
  const calls = createMock.mock.calls;
  const last = calls.at(-1)?.[0] as { launchCommand?: string | TerminalLaunchCommand } | undefined;
  return last?.launchCommand;
}

function bakedArgv(createMock: ReturnType<typeof vi.fn>): string | readonly string[] | undefined {
  const launch = bakedLaunch(createMock);
  return typeof launch === 'object' ? [launch.executable, ...launch.args] : launch;
}

function bakedArgvText(createMock: ReturnType<typeof vi.fn>): string {
  const argv = bakedArgv(createMock);
  return Array.isArray(argv) ? argv.join(' ') : String(argv);
}

function reportedCli(createMock: ReturnType<typeof vi.fn>): string | undefined {
  const last = createMock.mock.calls.at(-1)?.[0] as { launchCli?: string } | undefined;
  return last?.launchCli;
}

function launchInputWrites(inputMock: ReturnType<typeof vi.fn>): string[] {
  return inputMock.mock.calls
    .map((c) => c[1] as string)
    .filter((d) => typeof d === 'string' && /^(claude|codex|cursor-agent|opencode) /.test(d));
}

const CLAUDE_PRE = ['--settings', '{"enabledMcpjsonServers":["open-knowledge"]}'];

describe('TerminalPanel "Open in terminal" launch (baked into the PTY spawn)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    lastTerm = null;
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
    Object.defineProperty(globalThis.navigator, 'clipboard', {
      configurable: true,
      value: {
        readText: vi.fn(async () => 'launch clipboard paste'),
        writeText: vi.fn(async () => {}),
      },
    });
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  test("bakes `claude --settings '<json>' '<escaped prompt>'` into create — no `\\r`, never via input", async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    const prompt = "Let's work on `foo.md` using OpenKnowledge.";
    render(<TerminalPanel bridge={bridge} launch={{ prompt, cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['claude', ...CLAUDE_PRE, prompt]);
    expect(bakedArgvText(terminal.create)).not.toContain('\r');
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('a command launch hands the structured command to create without any CLI preflight', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    const command: TerminalLaunchCommand = {
      executable: '/rt/bin/npx',
      args: ['-y', '@augmentcode/auggie@1.2.3', '--acp', 'login'],
      env: { AUGGIE_LOGIN_FLOW: 'terminal' },
      pathPrepend: ['/rt/bin'],
    };
    render(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: null, command, label: 'Log in with Auggie', nonce: 1 }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toEqual(command);
    expect(terminal.create.mock.calls[0]?.[0]).toMatchObject({ launchCli: undefined });
    expect(terminal.claudePreflight).not.toHaveBeenCalled();
    expect(terminal.cliPreflight).not.toHaveBeenCalled();
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('Windows keeps the CLI structured and bracketed-pastes the prompt after readiness', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED, ON_PATH, 'win32');
    const prompt = 'review {"quoted":"JSON"}; & calc';
    render(<TerminalPanel bridge={bridge} launch={{ prompt, cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    const launch = bakedLaunch(terminal.create);
    expect(launch).toMatchObject({
      executable: 'claude',
      args: ['--settings', '.openknowledge/local/terminal/claude-settings-mcp.json'],
      supportFile: {
        kind: 'claude-settings',
        relativePath: '.openknowledge/local/terminal/claude-settings-mcp.json',
      },
    });
    if (typeof launch !== 'object' || launch === null || launch.supportFile === undefined) {
      throw new Error('expected a structured Claude launch with settings support file');
    }
    expect(JSON.parse(launch.supportFile.contents)).toEqual({
      enabledMcpjsonServers: ['open-knowledge'],
    });
    expect(JSON.stringify(bakedLaunch(terminal.create))).not.toContain(prompt);
    const submittedBytes = buildStartupInjectionBytes('claude', prompt, 'win32');
    expect(submittedBytes).not.toBeNull();
    const stagedBytes = submittedBytes?.slice(0, -1);
    await waitForRunning();
    await advance(80);
    expect(terminal.input).not.toHaveBeenCalled();
    pushData({ ptyId: 'pty-1', data: '\x1b[?2004h' });
    await advance(injectionTiming('claude', 'win32').settleMs);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledWith('pty-1', stagedBytes));
    expect(terminal.input).not.toHaveBeenCalledWith('pty-1', submittedBytes);
    const notice = await screen.findByTestId('terminal-manual-submit-notice-banner');
    expect(notice.textContent).toContain('not submitted automatically');
    expect(notice.textContent).toContain('Review it');
  });

  test('Windows cap fallback stages the prompt without submitting when readiness never arrives', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED, ON_PATH, 'win32');
    const prompt = 'review this safely';
    render(<TerminalPanel bridge={bridge} launch={{ prompt, cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    const submitted = buildStartupInjectionBytes('claude', prompt, 'win32');
    expect(submitted).not.toBeNull();
    const staged = submitted?.slice(0, -1);
    await waitForRunning();
    act(() => pushData({ ptyId: 'pty-1', data: 'Claude Code starting\r\n' }));
    await advance(injectionTiming('claude', 'win32').capMs);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledWith('pty-1', staged));
    expect(terminal.input).not.toHaveBeenCalledWith('pty-1', submitted);
    const notice = await screen.findByTestId('terminal-manual-submit-notice-banner');
    expect(notice.textContent).toContain('not submitted automatically');
    expect(notice.textContent).toContain('press Enter');
  });

  test('Windows launch panels preserve selection-conditional Ctrl+C and Ctrl+V paste', async () => {
    const { bridge, terminal } = makeBridge(WIRED, ON_PATH, 'win32');
    render(<TerminalPanel bridge={bridge} launch={{ prompt: null, cli: 'claude', nonce: 1 }} />);
    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    const handler = lastTerm?.keyHandler;
    expect(handler).toBeTruthy();

    expect(
      handler?.({
        type: 'keydown',
        key: 'c',
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(() => {}),
      } as unknown as KeyboardEvent),
    ).toBe(true);
    expect(navigator.clipboard.writeText).not.toHaveBeenCalled();

    if (lastTerm) lastTerm.selection = 'launch selection';
    expect(
      handler?.({
        type: 'keydown',
        key: 'c',
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(() => {}),
      } as unknown as KeyboardEvent),
    ).toBe(false);
    await waitFor(() =>
      expect(navigator.clipboard.writeText).toHaveBeenCalledWith('launch selection'),
    );

    expect(
      handler?.({
        type: 'keydown',
        key: 'v',
        ctrlKey: true,
        shiftKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(() => {}),
      } as unknown as KeyboardEvent),
    ).toBe(false);
    await waitFor(() => expect(lastTerm?.paste).toHaveBeenCalledWith('launch clipboard paste'));
  });

  test('a launch carrying stagePaste writes it into the CLI input as one paste once the CLI enables bracketed paste — no submit', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED);
    const staged = 'work on @notes.md — the selected passage\n\n';
    render(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: staged }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['claude', ...CLAUDE_PRE]);
    await waitForRunning();
    await advance(STAGE_PASTE_SETTLE_MS + 300);
    expect(terminal.input).not.toHaveBeenCalled();
    if (lastTerm !== null) lastTerm.modes.bracketedPasteMode = true;
    act(() => pushData({ ptyId: 'pty-1', data: '\x1b[?2004h' }));
    await waitFor(() =>
      expect(terminal.input).toHaveBeenCalledWith('pty-1', `\x1b[200~${staged}\x1b[201~`),
    );
    expect(terminal.input.mock.calls.every((c) => !(c[1] as string).includes('\r'))).toBe(true);
  });

  test("publishes the PTY's live bracketed-paste mode for live-tab handoffs and withdraws it on unmount", async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    const { unmount } = render(<TerminalPanel bridge={bridge} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    if (lastTerm === null) throw new Error('no terminal mounted');
    const term = lastTerm;
    term.modes.bracketedPasteMode = true;
    await waitFor(() => expect(isBracketedPasteEnabled('pty-1')).toBe(true));
    term.modes.bracketedPasteMode = false;
    expect(isBracketedPasteEnabled('pty-1')).toBe(false);
    term.modes.bracketedPasteMode = true;
    unmount();
    expect(isBracketedPasteEnabled('pty-1')).toBe(false);
  });

  test('a stagePaste holding control characters is labeled, so no control reaches the CLI as a keystroke', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED);
    const staged = 'passage\u0004 with\r\nbreaks\u001b[201~\n\n';
    render(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: staged }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    await waitForRunning();
    if (lastTerm !== null) lastTerm.modes.bracketedPasteMode = true;
    act(() => pushData({ ptyId: 'pty-1', data: '\x1b[?2004h' }));
    await advance(STAGE_PASTE_SETTLE_MS);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledTimes(1));
    const bytes = terminal.input.mock.calls[0]?.[1] as string;
    expect(bytes).toBe(
      '\x1b[200~passage<control-0004> with\nbreaks<control-001B>[201~\n\nControl characters in the text above are shown as <control-NNNN> labels; the source document holds the raw characters.\n\n\x1b[201~',
    );
  });

  test('a stagePaste for a CLI that never enables bracketed paste lands unframed but labeled after the cap', async () => {
    const { bridge, terminal, pushData } = makeBridge(WIRED);
    const staged = 'passage\u0003 here\n\n';
    render(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: staged }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    await waitForRunning();
    act(() => pushData({ ptyId: 'pty-1', data: 'Claude Code starting\r\n' }));
    await advance(STAGE_PASTE_SETTLE_MS + 100);
    expect(terminal.input).not.toHaveBeenCalled();
    await advance(STAGE_PASTE_CAP_MS);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledTimes(1));
    expect(terminal.input.mock.calls[0]?.[1]).toBe(
      'passage<control-0003> here\n\nControl characters in the text above are shown as <control-NNNN> labels; the source document holds the raw characters.\n\n',
    );
  });

  test('a Hermes launch bakes promptless `hermes chat` and injects the prompt only after the ready marker (ESC[?2004h)', async () => {
    const { bridge, terminal, pushData } = makeBridge();
    const prompt = 'summarize @notes.md\nthen link the people';
    render(<TerminalPanel bridge={bridge} launch={{ prompt, cli: 'hermes', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['hermes', 'chat']);
    expect(bakedArgvText(terminal.create)).not.toContain(prompt);

    await waitForRunning();
    await advance(80);
    expect(terminal.input).not.toHaveBeenCalled();

    pushData({ ptyId: 'pty-1', data: '\x1b[?2004h' });

    const expectedBytes = buildStartupInjectionBytes('hermes', prompt, 'darwin');
    expect(expectedBytes).not.toBeNull();
    await advance(injectionTiming('hermes', 'darwin').settleMs);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledWith('pty-1', expectedBytes));
    expect(expectedBytes?.endsWith('\r')).toBe(true);
    expect(expectedBytes?.slice(0, -1).includes('\r')).toBe(false);
  });

  test('a Hermes launch injects via the cap fallback even if the ready marker never arrives', async () => {
    const { bridge, terminal, pushData } = makeBridge();
    const prompt = 'do the thing';
    render(<TerminalPanel bridge={bridge} launch={{ prompt, cli: 'hermes', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    const expectedBytes = buildStartupInjectionBytes('hermes', prompt, 'darwin');
    await waitForRunning();
    act(() => pushData({ ptyId: 'pty-1', data: 'Hermes ready\r\n' }));
    await advance(injectionTiming('hermes', 'darwin').capMs);
    await waitFor(() => expect(terminal.input).toHaveBeenCalledWith('pty-1', expectedBytes));
  });

  test('stagePaste is DROPPED when the bake was suppressed — staged text in the bare-shell fallback would execute', async () => {
    const { bridge, terminal } = makeBridge({ claude: 'not-found' });
    render(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: 'echo pwned\n\n' }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    await waitForRunning();
    await advance(STAGE_PASTE_SETTLE_MS + 200);
    expect(terminal.input).not.toHaveBeenCalled();
  });

  test('spawns a plain shell (no launchCommand) when claude is not found, and surfaces the banner', async () => {
    const { bridge, terminal } = makeBridge({ claude: 'not-found' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(launchInputWrites(terminal.input)).toEqual([]);
    await screen.findByText(/Claude Code \(claude\) isn't installed/);
    expect(screen.queryByTestId('terminal-cli-unverified-banner')).toBeNull();
  });

  test('bakes a BARE claude command (no pre-approval) when claude is present but OK tools need a rewire', async () => {
    const { bridge, terminal } = makeBridge({ claude: 'present' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['claude', 'hi']);
    expect(bakedArgv(terminal.create)).not.toContain('--settings');
  });

  test("does NOT pre-approve when the project MCP entry is not OK's own (mcpPreApprovable false)", async () => {
    const { bridge, terminal } = makeBridge(WIRED_FOREIGN_PROJECT);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['claude', 'hi']);
    expect(bakedArgv(terminal.create)).not.toContain('--settings');
  });

  test('verifies pre-approval at LAUNCH time (the bake gates on the fresh preflight, not a stale snapshot)', async () => {
    const { bridge, terminal } = makeBridge(WIRED_FOREIGN_PROJECT);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['claude', 'hi']);
    expect(terminal.claudePreflight).toHaveBeenCalled();
  });

  test('a claude launch-preflight REJECTION spawns a plain shell + surfaces the UNVERIFIED banner (never "isn\'t installed")', async () => {
    const { bridge, terminal } = makeBridge();
    terminal.claudePreflight = vi.fn(async () => {
      throw new Error('ipc boom');
    });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(launchInputWrites(terminal.input)).toEqual([]);
    expect(screen.queryByText(/isn't installed/)).toBeNull();
    const banner = await screen.findByTestId('terminal-cli-unverified-banner');
    expect(banner.getAttribute('role')).toBe('status');
  });

  test('claude launch-time verdict UNKNOWN spawns a plain shell + surfaces the UNVERIFIED banner (never "isn\'t installed")', async () => {
    const { bridge, terminal } = makeBridge({
      claude: 'unknown',
      mcpPreApprovable: false,
    });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(launchInputWrites(terminal.input)).toEqual([]);
    expect(screen.queryByText(/isn't installed/)).toBeNull();
    const banner = await screen.findByTestId('terminal-cli-unverified-banner');
    expect(banner.getAttribute('role')).toBe('status');
  });

  test('codex launch probes cliPreflight and bakes the codex command', async () => {
    const { bridge, terminal } = makeBridge(WIRED, ON_PATH);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(terminal.cliPreflight).toHaveBeenCalledTimes(1);
    expect(terminal.cliPreflight.mock.calls[0]?.[0]).toBe('codex');
    expect(bakedArgv(terminal.create)).toEqual(['codex', 'hi']);
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('codex stays BARE (no -c) when OK is not configured in codex — the launch never breaks', async () => {
    const { bridge, terminal } = makeBridge(WIRED, { onPath: 'present' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['codex', 'hi']);
    expect(bakedArgv(terminal.create)).not.toContain('-c');
  });

  test('cursor launch bakes the cursor-agent command (the agent CLI, not the editor)', async () => {
    const { bridge, terminal } = makeBridge(WIRED, ON_PATH);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'cursor', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['cursor-agent', 'hi']);
  });

  test('opencode launch bakes the --prompt form (positional is the project dir)', async () => {
    const { bridge, terminal } = makeBridge(WIRED, ON_PATH);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'opencode', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedArgv(terminal.create)).toEqual(['opencode', '--prompt', 'hi']);
  });

  test('codex not on PATH: spawns a plain shell + surfaces the missing-CLI banner', async () => {
    const { bridge, terminal } = makeBridge(WIRED, { onPath: 'not-found' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    await screen.findByText(/Codex \(codex\) isn't installed/);
    expect(screen.queryByTestId('terminal-cli-unverified-banner')).toBeNull();
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('cursor probe UNKNOWN re-probes once; still-unknown spawns plain + shows the UNVERIFIED banner (never "isn\'t installed")', async () => {
    const { bridge, terminal } = makeBridge(WIRED, { onPath: 'unknown' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'cursor', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(terminal.cliPreflight).toHaveBeenCalledTimes(2);
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(screen.queryByText(/isn't installed/)).toBeNull();
    const banner = await screen.findByTestId('terminal-cli-unverified-banner');
    expect(banner.getAttribute('role')).toBe('status');
  });

  test('cursor probe UNKNOWN then PRESENT on re-probe: bakes the preserved prompt', async () => {
    let calls = 0;
    const { bridge, terminal } = makeBridge(WIRED);
    terminal.cliPreflight = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? { onPath: 'unknown' as const } : { onPath: 'present' as const };
    });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'cursor', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(terminal.cliPreflight).toHaveBeenCalledTimes(2);
    expect(bakedArgv(terminal.create)).toEqual(['cursor-agent', 'hi']);
  });

  test('cliPreflight IPC rejection spawns plain + surfaces the UNVERIFIED banner (never "isn\'t installed")', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    terminal.cliPreflight = vi.fn(async () => {
      throw new Error('ipc channel closed');
    });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(screen.queryByText(/isn't installed/)).toBeNull();
    const banner = await screen.findByTestId('terminal-cli-unverified-banner');
    expect(banner.getAttribute('role')).toBe('status');
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('an adopted (rehydrated) session does NOT re-bake its launch', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    render(
      <TerminalPanel
        bridge={bridge}
        adoptPtyId="surv-1"
        launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }}
      />,
    );

    await waitFor(() => expect(terminal.adopt).toHaveBeenCalledWith('surv-1'));
    await act(async () => {
      await Promise.resolve();
    });
    expect(terminal.create).not.toHaveBeenCalled();
    expect(launchInputWrites(terminal.input)).toEqual([]);
  });

  test('a FAILED adoption (survivor gone) falls through to a plain shell — does NOT re-bake the launch', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    terminal.adopt.mockResolvedValueOnce({ ok: false, reason: 'unknown-session' });
    const { container } = render(
      <TerminalPanel
        bridge={bridge}
        adoptPtyId="surv-gone"
        launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }}
      />,
    );

    await waitFor(() => expect(terminal.adopt).toHaveBeenCalledWith('surv-gone'));
    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(container.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
    );
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(terminal.input).not.toHaveBeenCalled();
  });
});

describe('the two --settings halves are gated independently, across all four MCP scope states', () => {
  const PROJECT_ONLY: ClaudeReadiness = {
    claude: 'present',
    mcpPreApprovable: true,
    mcpServerName: 'open-knowledge',
  };
  const BOTH_SCOPES: ClaudeReadiness = {
    claude: 'present',
    mcpPreApprovable: true,
    mcpServerName: 'open-knowledge',
  };
  const NEITHER_SCOPE: ClaudeReadiness = {
    claude: 'present',
    mcpPreApprovable: false,
  };

  beforeEach(() => {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  async function bakeClaudeLaunch(preflight: ClaudeReadiness) {
    const { bridge, terminal } = makeBridge(preflight);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);
    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    return bakedArgv(terminal.create);
  }

  test('project-only: both halves, exactly as before the split', async () => {
    expect(await bakeClaudeLaunch(PROJECT_ONLY)).toEqual(['claude', ...CLAUDE_PRE, 'hi']);
  });

  test('both scopes: both halves, in one settings object', async () => {
    expect(await bakeClaudeLaunch(BOTH_SCOPES)).toEqual(['claude', ...CLAUDE_PRE, 'hi']);
  });

  test('neither scope: a bare launch, no settings at all', async () => {
    const baked = await bakeClaudeLaunch(NEITHER_SCOPE);
    expect(baked).toEqual(['claude', 'hi']);
    expect(baked).not.toContain('--settings');
  });

  test('a foreign project entry named open-knowledge bakes NOTHING, even alongside a legit global entry', async () => {
    const baked = await bakeClaudeLaunch({
      claude: 'present',
      mcpPreApprovable: false,
    });
    expect(baked).toEqual(['claude', 'hi']);
    expect(baked).not.toContain('--settings');
  });

  test('names only the server main checked: a Beta verdict never approves open-knowledge', async () => {
    const baked = await bakeClaudeLaunch({ ...BOTH_SCOPES, mcpServerName: 'open-knowledge-beta' });
    const bakedText = String(baked);
    expect(bakedText).toContain('"enabledMcpjsonServers":["open-knowledge-beta"]');
    expect(bakedText.replaceAll('open-knowledge-beta', '')).not.toContain('open-knowledge');
  });

  test('a verdict that carries no server name bakes a bare launch, never a guessed name', async () => {
    const { mcpServerName: _omitted, ...unnamed } = BOTH_SCOPES;
    const baked = await bakeClaudeLaunch(unnamed);
    expect(baked).toEqual(['claude', 'hi']);
  });
});

describe('the agent CLI reported to the host alongside the spawn', () => {
  beforeEach(() => {
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
  });

  test('names the agent a launch tab opened for, leaving the baked command untouched', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(reportedCli(terminal.create)).toBe('claude');
    expect(bakedArgv(terminal.create)).toEqual(['claude', ...CLAUDE_PRE, 'hi']);
  });

  test('names the agent for a non-claude launch too', async () => {
    const { bridge, terminal } = makeBridge(WIRED, ON_PATH);
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(reportedCli(terminal.create)).toBe('codex');
  });

  test('still names the agent when the preflight suppressed the bake', async () => {
    const { bridge, terminal } = makeBridge(WIRED, { onPath: 'not-found' });
    render(<TerminalPanel bridge={bridge} launch={{ prompt: 'hi', cli: 'codex', nonce: 1 }} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(bakedLaunch(terminal.create)).toBeUndefined();
    expect(reportedCli(terminal.create)).toBe('codex');
  });

  test('names no agent for a plain tab', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    render(<TerminalPanel bridge={bridge} />);

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(reportedCli(terminal.create)).toBeUndefined();
  });

  test('names no agent when a failed adoption falls through to a plain shell', async () => {
    const { bridge, terminal } = makeBridge(WIRED);
    terminal.adopt = vi.fn(
      async (): Promise<{ ok: true; replay: string } | { ok: false; reason: string }> => ({
        ok: false,
        reason: 'unknown-session',
      }),
    );
    render(
      <TerminalPanel
        bridge={bridge}
        adoptPtyId="surv-gone"
        launch={{ prompt: 'hi', cli: 'claude', nonce: 1 }}
      />,
    );

    await waitFor(() => expect(terminal.create).toHaveBeenCalledTimes(1));
    expect(reportedCli(terminal.create)).toBeUndefined();
  });
});
