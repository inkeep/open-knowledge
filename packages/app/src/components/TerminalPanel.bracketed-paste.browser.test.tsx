import { useState } from 'react';
import { assert, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { terminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { isBracketedPasteEnabled } from './handoff/terminal-paste-mode';
import { TerminalPanel, type TerminalRerunOffer } from './TerminalPanel';

const CLIPBOARD_TEXT = 'before\x1b[0m\x1b[201~\necho after\n';
const BRACKETED_TEXT = '\x1b[200~before\u241b[0m\u241b[201~\recho after\r\x1b[201~';

function TerminalWithRerunOffer({ bridge }: { readonly bridge: OkDesktopBridge }) {
  const [rerun, setRerun] = useState<TerminalRerunOffer | null>({
    name: 'Claude',
    onRun: () => undefined,
    onDismiss: () => setRerun(null),
  });
  return <TerminalPanel bridge={bridge} adoptPtyId="pty-1" rerun={rerun} />;
}

async function openTerminal(
  platform: OkDesktopBridge['platform'],
  { bracketedPasteMode = true, rerunOffered = false } = {},
) {
  const input = vi.fn<OkDesktopBridge['terminal']['input']>();
  const dataListeners = new Set<Parameters<OkDesktopBridge['terminal']['onData']>[0]>();
  const replay = bracketedPasteMode ? '\x1b[?2004h' : '\x1b[?2004l';
  installDesktopBridgeStandIn({
    windowKind: 'terminal',
    otherMembers: {
      platform,
      terminal: {
        ...terminalPaneAnswers(),
        adopt: async () => ({ ok: true, replay, cols: 80, rows: 24 }),
        input,
        onData: (listener) => {
          dataListeners.add(listener);
          return () => {
            dataListeners.delete(listener);
          };
        },
      },
    },
  });
  assert.isDefined(window.okDesktop);
  renderWithI18n(
    rerunOffered ? (
      <TerminalWithRerunOffer bridge={window.okDesktop} />
    ) : (
      <TerminalPanel bridge={window.okDesktop} adoptPtyId="pty-1" />
    ),
  );
  await expect.element(page.getByRole('textbox')).toHaveFocus();
  expect(isBracketedPasteEnabled('pty-1')).toBe(bracketedPasteMode);
  const print = (data: string) => {
    for (const listener of dataListeners) listener({ ptyId: 'pty-1', data });
  };
  return { input, print };
}

async function pasteWithShortcut(text: string) {
  const readText = vi.spyOn(navigator.clipboard, 'readText').mockResolvedValue(text);
  onTestFinished(() => readText.mockRestore());
  await userEvent.keyboard('{Control>}{Shift>}v{/Shift}{/Control}');
}

function pasteNatively(text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  page
    .getByRole('textbox')
    .element()
    .dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
}

test.for(['linux', 'win32'] as const)(
  'Ctrl+Shift+V on %s shows every escape character inside one bracketed paste',
  async (platform) => {
    const { input } = await openTerminal(platform);
    await pasteWithShortcut(CLIPBOARD_TEXT);
    expect(input.mock.calls).toEqual([['pty-1', BRACKETED_TEXT]]);
  },
);

test('native paste shows every escape character inside one bracketed paste', async () => {
  const { input } = await openTerminal('darwin');
  pasteNatively(CLIPBOARD_TEXT);
  expect(input.mock.calls).toEqual([['pty-1', BRACKETED_TEXT]]);
});

test('ordinary multiline text stays in one bracketed paste', async () => {
  const { input } = await openTerminal('darwin');
  pasteNatively('first line\n\tsecond line\n');
  expect(input.mock.calls).toEqual([['pty-1', '\x1b[200~first line\r\tsecond line\r\x1b[201~']]);
});

test.for([
  { platform: 'linux', paste: pasteWithShortcut },
  { platform: 'darwin', paste: pasteNatively },
] as const)(
  '$platform preserves escape characters when bracketed paste is off',
  async ({ platform, paste }) => {
    const { input } = await openTerminal(platform, { bracketedPasteMode: false });
    await paste(CLIPBOARD_TEXT);
    expect(input.mock.calls).toEqual([['pty-1', 'before\x1b[0m\x1b[201~\recho after\r']]);
  },
);

test.for([
  { platform: 'linux', paste: pasteWithShortcut },
  { platform: 'darwin', paste: pasteNatively },
] as const)(
  '$platform preserves escape characters after the program turns bracketed paste off mid-session',
  async ({ platform, paste }) => {
    const { input, print } = await openTerminal(platform);
    await paste(CLIPBOARD_TEXT);
    await expect.poll(() => input.mock.calls).toEqual([['pty-1', BRACKETED_TEXT]]);
    print('\x1b[?2004l');
    await expect.poll(() => isBracketedPasteEnabled('pty-1')).toBe(false);
    await paste(CLIPBOARD_TEXT);
    await expect
      .poll(() => input.mock.calls)
      .toEqual([
        ['pty-1', BRACKETED_TEXT],
        ['pty-1', 'before\x1b[0m\x1b[201~\recho after\r'],
      ]);
  },
);

test.for([
  { kind: 'plain', text: 'ls\n', sent: '\x1b[200~ls\r\x1b[201~' },
  { kind: 'rewritten', text: CLIPBOARD_TEXT, sent: BRACKETED_TEXT },
] as const)(
  'a $kind paste with no key pressed withdraws the Run again offer',
  async ({ text, sent }) => {
    const { input } = await openTerminal('darwin', { rerunOffered: true });
    const runAgain = page.getByRole('button', { name: 'Run again', exact: true });
    await expect.element(runAgain).toBeVisible();
    pasteNatively(text);
    await expect.poll(() => input.mock.calls).toEqual([['pty-1', sent]]);
    await expect.element(runAgain).not.toBeInTheDocument();
  },
);
