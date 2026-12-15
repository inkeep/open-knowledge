import { screen } from '@testing-library/react';
import { ThemeProvider } from 'next-themes';
import { expect, test, vi } from 'vitest';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AccountPreferencesSection } from '@/settings/sections/AccountPreferencesSection';

test.each([
  { mode: 'light', palette: 'Dracula', painted: 'dark' },
  { mode: 'dark', palette: 'Catppuccin Latte', painted: 'light' },
] as const)(
  'clearing a palette of the other kind restores the chosen $mode mode',
  async ({ mode, palette, painted }) => {
    const h = mountSettingsSection(
      () => (
        <ThemeProvider attribute="class" defaultTheme={mode} storageKey="colour-panel-test">
          <ShellAccountSettings>
            <AccountPreferencesSection
              location="Preferences"
              open={() => {}}
              unavailable={() => null}
            />
          </ShellAccountSettings>
        </ThemeProvider>
      ),
      { settings: { 'appearance.theme': mode, 'appearance.language': 'en' } },
    );
    await h.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
    await h.user.click(
      await screen.findByRole('button', { name: `Use ${palette} as the ${mode} theme` }),
    );
    await h.settled();
    await vi.waitFor(() => expect(document.documentElement.classList.contains(painted)).toBe(true));
    await h.user.click(
      screen.getByRole('button', { name: `Use Default for the active ${mode} mode` }),
    );
    await h.settled();
    await vi.waitFor(() => expect(document.documentElement.classList.contains(mode)).toBe(true));
    expect(document.documentElement.hasAttribute('data-color-theme')).toBe(false);
  },
);
