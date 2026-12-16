import { Terminal } from '@xterm/xterm';
import { expect, onTestFinished, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { TerminalSize } from './terminal-pane-answers.test-helper';

export interface TuiFrame {
  readonly bytes: string;
  readonly screen: readonly string[];
}

export interface FullScreenTui {
  readonly firstFrame: TuiFrame;
  answer(text: string): TuiFrame;
  redraw(size: TerminalSize): TuiFrame;
}

const FOOTER_LEFT = '  ? for shortcuts';
const FOOTER_RIGHT = 'medium - /effort';
const STATUS = 'Working...';

export function fullScreenTui(size: TerminalSize): FullScreenTui {
  const { cols } = size;
  let { rows } = size;
  if (cols < FOOTER_LEFT.length + FOOTER_RIGHT.length + 1)
    throw new Error(`A ${cols}-column terminal is too narrow for the TUI footer`);
  const boxTop = `╭${'─'.repeat(cols - 2)}╮`;
  const boxMiddle = `│ >${' '.repeat(cols - 4)}│`;
  const boxBottom = `╰${'─'.repeat(cols - 2)}╯`;
  const footer = `${FOOTER_LEFT}${' '.repeat(cols - FOOTER_LEFT.length - FOOTER_RIGHT.length)}${FOOTER_RIGHT}`;
  const promptLines = [boxTop, boxMiddle, boxBottom, footer];
  const drawPrompt = [
    `${boxTop}\r\n`,
    `│ >\x1b[${cols}G│\r\n`,
    `${boxBottom}\r\n`,
    `${FOOTER_LEFT}\x1b[${cols - FOOTER_RIGHT.length + 1}G${FOOTER_RIGHT}`,
  ].join('');
  const history = Array.from({ length: rows + 8 }, (_, index) => `output line ${index + 1}`);
  let lines = [...history.slice(0, -1), STATUS, ...promptLines];
  const visible = () => lines.slice(-rows);
  const firstFrame: TuiFrame = {
    bytes: [
      ...history.map((line) => `${line}\r\n`),
      drawPrompt,
      `\x1b[4A\r${STATUS}\x1b[K\x1b[4B\x1b[${cols}G`,
    ].join(''),
    screen: visible(),
  };
  return {
    firstFrame,
    answer(text) {
      const answerLine = `Answer: ${text}`;
      lines = [...lines.slice(0, -promptLines.length), answerLine, ...promptLines];
      return { bytes: `\r\x1b[3A\x1b[J${answerLine}\r\n${drawPrompt}`, screen: visible() };
    },
    redraw(next) {
      if (next.cols !== cols)
        throw new Error(`The TUI redraws at ${cols} columns, not ${next.cols}`);
      rows = next.rows;
      lines[history.length - 1] = `Working at ${cols} × ${rows}`;
      const screen = visible();
      return {
        bytes: `\x1b[H${screen.map((line) => `\x1b[2K${line}`).join('\r\n')}\x1b[${cols}G`,
        screen,
      };
    },
  };
}

export function observeTerminalScreens() {
  const screens = new WeakMap<Element, (string | undefined)[]>();
  const open = Terminal.prototype.open;
  const spy = vi.spyOn(Terminal.prototype, 'open').mockImplementation(function (
    this: Terminal,
    parent,
  ) {
    open.call(this, parent);
    const element = this.element;
    if (element === undefined) throw new Error('The opened terminal has no element');
    this.onRender(() => {
      const buffer = this.buffer.active;
      screens.set(
        element,
        Array.from({ length: this.rows }, (_, row) =>
          buffer.getLine(buffer.viewportY + row)?.translateToString(true),
        ),
      );
    });
  });
  onTestFinished(() => spy.mockRestore());

  function shownTerminalRows(tabName: string) {
    const tab = page.getByRole('tab', { name: tabName, exact: true }).element();
    const panelId = tab.getAttribute('aria-controls');
    const panel = panelId === null ? null : document.getElementById(panelId);
    if (panel === null) throw new Error(`The ${tabName} tab controls no panel`);
    if (panel.getClientRects().length === 0) return null;
    const terminal = panel.querySelector('.xterm');
    const rows = terminal && screens.get(terminal);
    if (!rows) throw new Error(`The ${tabName} terminal has not rendered`);
    return rows;
  }

  async function expectShownTerminalRows(tabName: string, screen: readonly string[]) {
    await expect.poll(() => shownTerminalRows(tabName), { timeout: 2000 }).toEqual(screen);
  }

  return {
    members: {
      accessibility: { isScreenReaderActive: () => false, onScreenReaderChanged: () => () => {} },
    },
    shownTerminalRows,
    expectShownTerminalRows,
  };
}

// UPSTREAM(@xterm/xterm@6.0.0): the accessibility tree refreshes at most once per this many ms (TimeBasedDebouncer, not exported), so keep this equal to it
const XTERM_ACCESSIBILITY_REFRESH_MS = 1000;

const XTERM_ACCESSIBILITY_TREE_POLL = { timeout: 2 * XTERM_ACCESSIBILITY_REFRESH_MS };

export function terminalTreeText(): string {
  return [...document.querySelectorAll('.xterm-accessibility-tree')]
    .map((tree) => tree.textContent ?? '')
    .join('\n');
}

export async function expectTerminalTreeToContain(text: string) {
  await expect.poll(terminalTreeText, XTERM_ACCESSIBILITY_TREE_POLL).toContain(text);
}
