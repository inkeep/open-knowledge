import { TERMINAL_CLIS } from '@inkeep/openknowledge-core/handoff';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalCliMissingBanner } from './TerminalCliMissingBanner';

function makeBridge() {
  const openExternal = vi.fn(async (_url: string) => {});
  return {
    bridge: { shell: { openExternal } } as unknown as OkDesktopBridge,
    openExternal,
  };
}

describe('TerminalCliMissingBanner', () => {
  test('"Get Codex" opens the Codex CLI docs URL', async () => {
    const { bridge, openExternal } = makeBridge();
    renderWithI18n(<TerminalCliMissingBanner cli="codex" bridge={bridge} onDismiss={() => {}} />);

    expect(screen.getByText(/Codex \(codex\) isn't installed/)).toBeTruthy();

    await page.getByRole('button', { name: 'Get Codex' }).click();
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith(TERMINAL_CLIS.codex.docsUrl);
  });

  test('Claude uses the missing-CLI banner and opens its installation docs', async () => {
    const { bridge, openExternal } = makeBridge();
    renderWithI18n(<TerminalCliMissingBanner cli="claude" bridge={bridge} onDismiss={() => {}} />);
    expect(screen.getByTestId('terminal-cli-missing-banner').textContent).toContain('Claude Code');
    expect(screen.queryByTestId('terminal-readiness-banner')).toBeNull();
    await page.getByRole('button', { name: 'Get Claude Code' }).click();
    expect(openExternal).toHaveBeenCalledWith(TERMINAL_CLIS.claude.docsUrl);
  });

  test('"Get Cursor" opens the Cursor CLI docs URL (binary is cursor-agent)', async () => {
    const { bridge, openExternal } = makeBridge();
    renderWithI18n(<TerminalCliMissingBanner cli="cursor" bridge={bridge} onDismiss={() => {}} />);

    expect(screen.getByText(/Cursor \(cursor-agent\) isn't installed/)).toBeTruthy();
    await page.getByRole('button', { name: 'Get Cursor' }).click();
    expect(openExternal).toHaveBeenCalledWith(TERMINAL_CLIS.cursor.docsUrl);
  });

  test('the dismiss control fires onDismiss without opening docs', async () => {
    const { bridge, openExternal } = makeBridge();
    const onDismiss = vi.fn(() => {});
    renderWithI18n(<TerminalCliMissingBanner cli="codex" bridge={bridge} onDismiss={onDismiss} />);

    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(openExternal).not.toHaveBeenCalled();
  });
});
