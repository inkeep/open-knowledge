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
  COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH,
  COPILOT_STARTUP_IN_FRESH_FOLDER_IN_A_236_COLUMN_TERMINAL,
  COPILOT_STARTUP_IN_FRESH_FOLDER_IN_AN_8_ROW_TERMINAL,
  COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH,
  COPILOT_STARTUP_IN_TRUSTED_FOLDER,
  COPILOT_TRUST_DECLINED_IN_AN_8_ROW_TERMINAL,
  COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER,
} from './copilot-cli-startup-output.test-helper';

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
const PERSON_RELAUNCHES_COPILOT_MS = 1_000;
const ZSH_PROMPT =
  '\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m \r \r' +
  '\r\x1b[0m\x1b[27m\x1b[24m\x1b[Jada@mac 3f6e0c1a-2b4d-4e8f-9a1b-5c7d8e9f0a1b % \x1b[K\x1b[?2004h';
const SYNTHETIC_BASH_PROMPT_WITH_TPUT_SGR0_BEFORE_ARROW = '\x1b[?2004hada@mac ~ \x1b(B\x1b[m❯ ';
const COPILOT_EXIT = COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER.afterTrustDeclined;
const COPILOT_DRAWS_ITS_INPUT_PROMPT = '\x1b[m❯';

type CopilotStartupAccepted = {
  readonly beforeTrustPrompt: readonly string[];
  readonly trustPromptDrawnAfterMs: number;
  readonly trustPrompt: readonly string[];
  readonly afterTrustAnswered: readonly string[];
};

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
      }) => ({ ok: true as const, ptyId: 'pty-1', folder: null }),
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

const windowsCopilot = startupInjectionFor('copilot', 'win32');
if (windowsCopilot === undefined)
  throw new Error('expected a Windows startup injection for copilot');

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

async function personLaunchesCopilotAndTrustsTheFolder(
  emitOutput: ReturnType<typeof makeBridge>['emitOutput'],
  startup: CopilotStartupAccepted,
): Promise<void> {
  emitOutput(startup.beforeTrustPrompt);
  await advance(startup.trustPromptDrawnAfterMs);
  emitOutput(startup.trustPrompt);
  await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
  emitOutput(startup.afterTrustAnswered);
  await advance(STAGE_PASTE_CAP_MS);
}

function sentLaunch(create: ReturnType<typeof vi.fn>): TerminalLaunchCommand {
  const launch = (create.mock.calls.at(-1)?.[0] as { launchCommand?: unknown } | undefined)
    ?.launchCommand;
  if (typeof launch !== 'object' || launch === null) throw new Error('No CLI launch was sent');
  return launch as TerminalLaunchCommand;
}

describe('text the app types into GitHub Copilot CLI at startup reaches its input, not its folder-trust prompt', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    (globalThis as { ResizeObserver: unknown }).ResizeObserver = MockResizeObserver;
  });
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  test('a staged selection send in a fresh session folder waits while Copilot asks to trust the folder, then lands in its input once, unsent, after the brain note', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'copilot', args: [] });

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\n${SELECTION_PASTE}\x1b[201~`],
    ]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('on Windows a Copilot prompt in a fresh session folder waits while Copilot asks to trust the folder, then lands in its input once, unsent', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('win32', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: 'Summarize this brain', cli: 'copilot', nonce: 1 }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'copilot', args: [] });

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(windowsCopilot.capMs);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\nSummarize this brain\x1b[201~`],
    ]);

    await advance(windowsCopilot.capMs);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('on Windows, on the first Copilot launch on the machine, a Copilot prompt types nothing before Copilot draws its input, then lands in its input once, unsent, after the person trusts the folder', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('win32', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: 'Summarize this brain', cli: 'copilot', nonce: 1 }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'copilot', args: [] });

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH;
    expect(startup.trustPromptDrawnAfterMs).toBeGreaterThan(windowsCopilot.settleMs);
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(windowsCopilot.capMs);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\nSummarize this brain\x1b[201~`],
    ]);

    await advance(windowsCopilot.capMs);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send is dropped, never typed into the trust prompt or pasted at the shell, when the person declines to trust the folder', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput([...startup.afterTrustDeclined, ZSH_PROMPT]);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    await personLaunchesCopilotAndTrustsTheFolder(
      emitOutput,
      COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH,
    );
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('a staged selection send dropped when the person declines to trust the folder never reaches a Copilot they relaunch from the shell right away and trust', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    emitOutput([...startup.afterTrustDeclined, ZSH_PROMPT]);
    await advance(PERSON_RELAUNCHES_COPILOT_MS);

    await personLaunchesCopilotAndTrustsTheFolder(
      emitOutput,
      COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH,
    );
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('a staged selection send dropped when the person declines to trust the folder is never pasted at a shell prompt that draws ❯ right after a style reset', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_TRUST_DECLINED_IN_FRESH_FOLDER;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    emitOutput([...startup.afterTrustDeclined, SYNTHETIC_BASH_PROMPT_WITH_TPUT_SGR0_BEFORE_ARROW]);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('a staged selection send is never pasted at the shell when Copilot exits right after the person trusts the folder, before the paste is due', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_AFTER_EARLIER_LAUNCH;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    emitOutput([...startup.afterTrustAnswered, ...COPILOT_EXIT, ZSH_PROMPT]);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('in an 8-row terminal, where Copilot shortens its trust prompt, a staged selection send waits for the answer, then lands in its input once, unsent', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_IN_AN_8_ROW_TERMINAL;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('in an 8-row terminal a staged selection send is dropped, never typed into the trust prompt or pasted at the shell, when the person declines to trust the folder', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_TRUST_DECLINED_IN_AN_8_ROW_TERMINAL;
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput([...startup.afterTrustDeclined, ZSH_PROMPT]);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    await personLaunchesCopilotAndTrustsTheFolder(
      emitOutput,
      COPILOT_STARTUP_IN_FRESH_FOLDER_IN_AN_8_ROW_TERMINAL,
    );
    expect(terminal.input.mock.calls).toEqual([]);
  });

  test('in a 236-column terminal, where Copilot draws its trust prompt only after the paste settle delay has passed, a staged selection send types nothing before Copilot draws its input, then lands in its input once, unsent, after the answer', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_IN_A_236_COLUMN_TERMINAL;
    expect(startup.trustPromptDrawnAfterMs).toBeGreaterThan(STAGE_PASTE_SETTLE_MS);
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send on the first Copilot launch on the machine types nothing before Copilot draws its input, then lands in its input once, unsent, after the person trusts the folder', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const startup = COPILOT_STARTUP_IN_FRESH_FOLDER_ON_FIRST_LAUNCH;
    expect(startup.trustPromptDrawnAfterMs).toBeGreaterThan(STAGE_PASTE_SETTLE_MS);
    emitOutput(startup.beforeTrustPrompt);
    await advance(startup.trustPromptDrawnAfterMs);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.trustPrompt);
    await advance(PERSON_READS_THE_TRUST_PROMPT_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(startup.afterTrustAnswered);
    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send in a folder Copilot already trusts types nothing before Copilot draws its input, then lands in its input once, unsent, within the paste settle delay of that draw', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);
    expect(sentLaunch(terminal.create)).toEqual({ executable: 'copilot', args: [] });

    const inputPromptDrawn = COPILOT_STARTUP_IN_TRUSTED_FOLDER.findIndex((chunk) =>
      chunk.includes(COPILOT_DRAWS_ITS_INPUT_PROMPT),
    );
    const bracketedPasteOn = COPILOT_STARTUP_IN_TRUSTED_FOLDER.findIndex((chunk) =>
      chunk.includes(BRACKETED_PASTE_ON),
    );
    expect(bracketedPasteOn).toBeGreaterThanOrEqual(0);
    expect(inputPromptDrawn).toBeGreaterThan(bracketedPasteOn);
    expect(2 * STAGE_PASTE_SETTLE_MS).toBeLessThan(STAGE_PASTE_CAP_MS);

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(0, inputPromptDrawn));
    await advance(STAGE_PASTE_SETTLE_MS);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(inputPromptDrawn));
    await advance(STAGE_PASTE_SETTLE_MS);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('a staged selection send in a folder Copilot already trusts, where Copilot draws its input just before the paste cap, types nothing until the full paste settle delay after that draw, then lands in its input once, unsent', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('darwin', {});
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: null, cli: 'copilot', nonce: 1, stagePaste: SELECTION_PASTE }}
      />,
    );
    await untilStartResolved(terminal.start);

    const inputPromptDrawn = COPILOT_STARTUP_IN_TRUSTED_FOLDER.findIndex((chunk) =>
      chunk.includes(COPILOT_DRAWS_ITS_INPUT_PROMPT),
    );
    expect(inputPromptDrawn).toBeGreaterThan(0);
    expect(STAGE_PASTE_SETTLE_MS).toBeLessThan(STAGE_PASTE_CAP_MS);
    const inputPromptDrawnAfterMs = STAGE_PASTE_CAP_MS - STAGE_PASTE_SETTLE_MS / 2;

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(0, inputPromptDrawn));
    await advance(inputPromptDrawnAfterMs);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(inputPromptDrawn));
    await advance(STAGE_PASTE_SETTLE_MS - 1);
    expect(terminal.input.mock.calls).toEqual([]);

    await advance(1);
    expect(terminal.input.mock.calls).toEqual([['pty-1', `\x1b[200~${SELECTION_PASTE}\x1b[201~`]]);

    await advance(STAGE_PASTE_CAP_MS);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });

  test('on Windows a Copilot prompt in a folder Copilot already trusts, where Copilot draws its input just before the startup cap, types nothing until the full startup settle delay after that draw, then lands in its input once, unsent', async () => {
    const { bridge, terminal, emitOutput } = makeBridge('win32', {
      cli: { onPath: 'present', scratchNote: SCRATCH_NOTE },
    });
    renderWithI18n(
      <TerminalPanel
        bridge={bridge}
        launch={{ prompt: 'Summarize this brain', cli: 'copilot', nonce: 1 }}
      />,
    );
    await untilStartResolved(terminal.start);

    const inputPromptDrawn = COPILOT_STARTUP_IN_TRUSTED_FOLDER.findIndex((chunk) =>
      chunk.includes(COPILOT_DRAWS_ITS_INPUT_PROMPT),
    );
    expect(inputPromptDrawn).toBeGreaterThan(0);
    expect(windowsCopilot.settleMs).toBeLessThan(windowsCopilot.capMs);
    const inputPromptDrawnAfterMs = windowsCopilot.capMs - windowsCopilot.settleMs / 2;

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(0, inputPromptDrawn));
    await advance(inputPromptDrawnAfterMs);
    expect(terminal.input.mock.calls).toEqual([]);

    emitOutput(COPILOT_STARTUP_IN_TRUSTED_FOLDER.slice(inputPromptDrawn));
    await advance(windowsCopilot.settleMs - 1);
    expect(terminal.input.mock.calls).toEqual([]);

    await advance(1);
    expect(terminal.input.mock.calls).toEqual([
      ['pty-1', `\x1b[200~${SCRATCH_NOTE.note}\n\nSummarize this brain\x1b[201~`],
    ]);

    await advance(windowsCopilot.capMs);
    expect(terminal.input).toHaveBeenCalledTimes(1);
  });
});
