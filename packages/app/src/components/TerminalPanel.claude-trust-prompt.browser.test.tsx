import {
  CLI_NAME,
  startupInjectionFor,
  type TerminalCli,
  type TerminalLaunchCommand,
  type TerminalScratchNote,
} from '@inkeep/openknowledge-core';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type {
  ClaudeReadiness,
  CliReadiness,
  OkDesktopBridge,
  OkPtyData,
} from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import {
  CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER,
  CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER,
} from './claude-code-startup-output.test-helper';

class MockFitAddon {
  fit = vi.fn(() => {});
}
class MockWebglAddon {}
class MockWebLinksAddon {}
class MockUnicode11Addon {}

const BRACKETED_PASTE_ON = '\x1b[?2004h';
const BRACKETED_PASTE_OFF = '\x1b[?2004l';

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
  write = vi.fn((data: string, cb?: () => void) => {
    const on = data.lastIndexOf(BRACKETED_PASTE_ON);
    const off = data.lastIndexOf(BRACKETED_PASTE_OFF);
    if (on !== off) this.modes.bracketedPasteMode = on > off;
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

const SCRATCH_NOTE: TerminalScratchNote = {
  note:
    'The user\'s brain is "Wine", stored in OpenKnowledge. Your working folder is a scratch workbench, not the brain. ' +
    'When the user asks about their files, documents, or brain, they mean this brain: read and change it with the ' +
    '`openknowledge-cloud` command, which is already pinned to it, so leave out `--brain`; "Wine" is a display name, ' +
    'not a value for `--brain`.',
};
const SELECTION_PASTE = '@cloud-rig-seed.md\n\n> Seeded before the desktop window opened.\n\n';
const PERSON_READS_THE_TRUST_PROMPT_MS = 30_000;
const FIRST_DRAW_OF_TRUST_PROMPT = 4;
const [CLAUDE_CODE_LEAVES_ITS_PROMPT] = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.afterTrustAnswered;
const ZSH_PROMPT =
  '\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m \r \r' +
  '\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jada@mac 3f6e0c1a-2b4d-4e8f-9a1b-5c7d8e9f0a1b % \x1b[K\x1b[?2004h';
const ZSH_RUNS_A_COMMAND = 'claude\x1b[?2004l\r\r\n';
const BASH_3_2_PROMPT = 'bash-3.2$ ';

function makeBridge(
  platform: OkDesktopBridge['platform'],
  answers: { readonly claude?: ClaudeReadiness; readonly cli?: CliReadiness },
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
    adopt: vi.fn(async () => ({ ok: true as const, replay: '', cols: 80, rows: 24 })),
    start: vi.fn(async (_id: string) => ({ ok: true as const, replay: '', cols: 80, rows: 24 })),
    onData: vi.fn((cb: (m: OkPtyData) => void) => {
      dataSubs.push(cb);
      return vi.fn(() => {});
    }),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => answers.claude ?? { claude: 'present' as const }),
    cliPreflight: vi.fn(async (_cli: TerminalCli) => answers.cli ?? { onPath: 'present' as const }),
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
    emitOutput: (chunks: readonly string[]) =>
      act(() => {
        for (const data of chunks) for (const f of dataSubs) f({ ptyId: 'pty-1', data });
      }),
  };
}

const { TerminalPanel, STAGE_PASTE_CAP_MS, STAGE_PASTE_SETTLE_MS } = await import(
  './TerminalPanel'
);

const windowsClaude = startupInjectionFor('claude', 'win32');
if (windowsClaude === undefined) throw new Error('expected a Windows startup injection for claude');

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

function sentLaunch(create: ReturnType<typeof vi.fn>): TerminalLaunchCommand {
  const launch = (create.mock.calls.at(-1)?.[0] as { launchCommand?: unknown } | undefined)
    ?.launchCommand;
  if (typeof launch !== 'object' || launch === null) throw new Error('No CLI launch was sent');
  return launch as TerminalLaunchCommand;
}

describe('text the app types into Claude Code at startup reaches its input, not its folder-trust prompt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  test('a staged selection send in a fresh session folder waits while Claude Code asks to trust the folder, then lands in its input once, unsent, after the brain note', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      claude: { claude: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'claude', args: [] });

    const { trustPrompt, afterTrustAnswered } = CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER;
    const firstDraw = trustPrompt[FIRST_DRAW_OF_TRUST_PROMPT];
    expect(firstDraw).toContain('\u001b[11Gtrust\u001b[17Gthis\u001b[22Gfolder');
    emitOutput(trustPrompt.slice(0, FIRST_DRAW_OF_TRUST_PROMPT + 1));
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(trustPrompt.slice(FIRST_DRAW_OF_TRUST_PROMPT + 1));
    const [answered, ...claudeCodeStarts] = afterTrustAnswered;
    expect(answered.endsWith(BRACKETED_PASTE_OFF)).toBe(true);
    emitOutput([answered]);
    await advance(STAGE_PASTE_SETTLE_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(claudeCodeStarts);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\n${SELECTION_PASTE}\x1b[201~`],
    ]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send is dropped, never pasted at the shell, when the person declines to trust the folder and zsh shows its prompt', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      claude: { claude: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    emitOutput(CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput([CLAUDE_CODE_LEAVES_ITS_PROMPT, ZSH_PROMPT]);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    emitOutput([ZSH_RUNS_A_COMMAND, ...CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt]);
    emitOutput(CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.afterTrustAnswered);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('a staged selection send is never typed at the shell when the person declines to trust the folder and a shell without bracketed paste shows its prompt', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      claude: { claude: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    emitOutput(CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput([CLAUDE_CODE_LEAVES_ITS_PROMPT, BASH_3_2_PROMPT]);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('on Windows a Claude Code prompt in a fresh session folder waits while Claude Code asks to trust the folder, then lands in its input once', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('win32', {
      claude: { claude: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: 'Summarize this brain', cli: 'claude', nonce: 1 }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'claude', args: [] });

    emitOutput(CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(CLAUDE_CODE_STARTUP_IN_UNTRUSTED_FOLDER.afterTrustAnswered);
    await advance(windowsClaude.capMs);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\nSummarize this brain\x1b[201~`],
    ]);

    await advance(windowsClaude.capMs);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send in a folder Claude Code already trusts lands in its input once, unsent, within the paste cap', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'claude', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'claude', args: [] });

    emitOutput(CLAUDE_CODE_STARTUP_IN_TRUSTED_FOLDER);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });
});
