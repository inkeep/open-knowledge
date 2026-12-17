import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TerminalCliUnverifiedBanner } from './TerminalCliUnverifiedBanner';

describe('TerminalCliUnverifiedBanner', () => {
  test('names the brand + binary without claiming absence, as an announced status strip', () => {
    renderWithI18n(<TerminalCliUnverifiedBanner cli="codex" onDismiss={() => {}} />);

    expect(screen.getByText(/Couldn't verify that Codex \(codex\) is available/)).toBeTruthy();
    expect(screen.queryByText(/isn't installed/)).toBeNull();

    const banner = screen.getByTestId('terminal-cli-unverified-banner');
    expect(banner.getAttribute('role')).toBe('status');
  });

  test('renders the registry binary for a CLI whose bin differs from its id', () => {
    renderWithI18n(<TerminalCliUnverifiedBanner cli="cursor" onDismiss={() => {}} />);

    expect(
      screen.getByText(/Couldn't verify that Cursor \(cursor-agent\) is available/),
    ).toBeTruthy();
  });

  test('the dismiss control fires onDismiss', async () => {
    const onDismiss = vi.fn(() => {});
    renderWithI18n(<TerminalCliUnverifiedBanner cli="claude" onDismiss={onDismiss} />);

    await page.getByRole('button', { name: 'Dismiss' }).click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });
});
