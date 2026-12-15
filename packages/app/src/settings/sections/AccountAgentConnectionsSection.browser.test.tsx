import { screen, within } from '@testing-library/react';
import axe from 'axe-core';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import {
  colorContrastOf,
  parkPointerInCorner,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { settleAnimations } from '../../../tests/foundation/theme-contrast.test-helper';
import { AccountAgentConnectionsSection } from './AccountAgentConnectionsSection';

const ORIGIN = 'https://app.example.com';
const HOST = 'app.example.com';

function mountAgentConnections() {
  return mountSettingsSection(() => <AccountAgentConnectionsSection origin={ORIGIN} />);
}

function section() {
  return screen.findByRole('region', { name: 'Connect an AI tool' });
}

describe('Agent connections', () => {
  test('the section says where to paste the MCP address, and its row shows the address, left untranslated', async () => {
    mountAgentConnections();
    const connect = await section();
    expect(within(connect).getByText('MCP address')).toBeVisible();
    expect(
      within(connect).getByText(
        "Paste the MCP address into your AI tool's MCP or connector settings to reach every cloud brain you can open.",
      ),
    ).toBeVisible();
    const origin = within(connect).getByText(`${HOST}/`);
    const path = within(connect).getByText('mcp');
    expect(origin).toBeVisible();
    expect(path).toBeVisible();
    const address = origin.closest('[translate="no"]');
    expect(address?.textContent).toBe(`${HOST}/mcp`);
    expect(address?.contains(path)).toBe(true);
  });

  test('the copy button is labelled and copies the MCP address', async () => {
    onTestFinished(() => vi.restoreAllMocks());
    const clipboardWrite = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    const h = mountAgentConnections();
    const connect = await section();
    await h.user.click(within(connect).getByRole('button', { name: 'Copy MCP address' }));
    await vi.waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(`${ORIGIN}/mcp`));
  });
});

describe('Agent connections in the default themes', () => {
  test.each(THEMES)('the section passes axe in the %s theme', async (theme) => {
    localStorage.setItem('ok-theme-v1', theme);
    const h = mountAgentConnections();
    const connect = await section();
    await vi.waitFor(() => expect(document.documentElement.classList.contains(theme)).toBe(true));
    expect(document.documentElement.classList.contains('dark')).toBe(theme === 'dark');
    await parkPointerInCorner(h.user);
    await settleAnimations();

    const results = await axe.run(connect);
    const evidence = JSON.stringify(
      [...results.violations, ...results.incomplete].map((rule) => ({
        id: rule.id,
        nodes: rule.nodes.map((node) => node.html),
      })),
    );
    expect(results.violations, evidence).toEqual([]);
    expect(results.incomplete, evidence).toEqual([]);

    const report = await colorContrastOf(connect);
    expect(report.checked, JSON.stringify(report)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('>Connect an AI tool<'),
        expect.stringContaining('>MCP address<'),
        expect.stringContaining('to reach every cloud brain you can open.<'),
        expect.stringContaining(`>${HOST}/<`),
        expect.stringContaining('>mcp<'),
      ]),
    );
  });
});
