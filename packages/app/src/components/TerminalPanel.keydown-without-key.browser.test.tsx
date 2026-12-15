import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

class MockWebglAddon {
  dispose() {}
}

vi.doMock('@xterm/addon-webgl', async (importOriginal) => {
  const actualWebgl = await importOriginal<object>();
  return { ...actualWebgl, WebglAddon: MockWebglAddon };
});

const { TerminalPanel } = await import('./TerminalPanel');

afterEach(() => {
  cleanup();
});

function linuxBridge() {
  const terminal = {
    create: vi.fn(async () => ({ ok: true as const, ptyId: 'pty-1' })),
    input: vi.fn((_id: string, _d: string) => {}),
    resize: vi.fn(() => {}),
    kill: vi.fn(async () => {}),
    drain: vi.fn(() => {}),
    adopt: vi.fn(async () => ({ ok: true as const, replay: '' })),
    start: vi.fn(async () => ({ ok: true as const, replay: '' })),
    onData: vi.fn(() => vi.fn(() => {})),
    onExit: vi.fn(() => vi.fn(() => {})),
    onNotice: vi.fn(() => vi.fn(() => {})),
    claudePreflight: vi.fn(async () => ({ claude: 'present' as const })),
    cliPreflight: vi.fn(async () => ({ onPath: 'present' as const })),
  };
  return {
    bridge: {
      terminal,
      shell: { openExternal: vi.fn(async () => {}) },
      config: { e2eSmoke: false },
      platform: 'linux',
      getPathForFile: (file: File) => `/home/me/${file.name}`,
    } as unknown as OkDesktopBridge,
    terminal,
  };
}

test('a keydown that carries no key, as browser autofill sends, raises no error and types nothing', async () => {
  const { bridge, terminal } = linuxBridge();
  renderWithI18n(<TerminalPanel bridge={bridge} />);
  await waitFor(() =>
    expect(document.querySelector('[data-terminal-status="running"]')).not.toBeNull(),
  );
  const input = await waitFor(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>('.xterm-helper-textarea');
    if (textarea === null) throw new Error('the terminal has no input');
    return textarea;
  });
  input.focus();
  const errors: unknown[] = [];
  const recordError = (event: ErrorEvent) => errors.push(event.error);
  window.addEventListener('error', recordError);
  input.dispatchEvent(new Event('keydown', { bubbles: true, cancelable: true }));
  window.removeEventListener('error', recordError);

  expect(errors).toEqual([]);
  expect(terminal.input).not.toHaveBeenCalled();

  await userEvent.keyboard('a');
  await waitFor(() => expect(terminal.input).toHaveBeenCalledWith('pty-1', 'a'));
  expect(terminal.input).toHaveBeenCalledTimes(1);
});
