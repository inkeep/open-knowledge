import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
} from './personal-settings-page.test-helper';

test('the first read shows loading without row values', async () => {
  let release: (() => void) | undefined;
  const h = renderCloudWebAt('/~/account', {}, undefined, (fake) => {
    release = fake.hold('me.settings.get').release;
  });
  await h.shownAt('/~/account');
  try {
    await expect
      .element(await screen.findByText('Loading', { selector: '.sr-only' }))
      .toBeInTheDocument();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
  } finally {
    release?.();
  }
  await expect.element(await screen.findByRole('radio', { name: 'System' })).toBeChecked();
});

test('a failed first read shows the ordinary section error and can be retried', async () => {
  const h = renderCloudWebAt('/~/account', {}, undefined, (fake) => {
    fake.failNext('me.settings.get', { status: 403 });
  });
  await h.shownAt('/~/account');
  await expect.element(await screen.findByText("This section couldn't be loaded.")).toBeVisible();
  await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
  await expect.element(await screen.findByRole('radio', { name: 'System' })).toBeChecked();
});

test.each(PERSONAL_PAGE_HOSTS)(
  '%s leaves the first paint in place until the personal read answers',
  async (host) => {
    document.documentElement.setAttribute('data-color-theme', 'catppuccin-latte');
    const h = await openPersonalSettingsPage(
      host,
      {
        'appearance.theme': 'dark',
        'appearance.language': 'en',
        'appearance.colorThemeDark': 'dracula',
      },
      true,
      { holdRead: true },
    );
    await screen.findByText('Loading', { selector: '.sr-only' });
    expect(document.documentElement.getAttribute('data-color-theme')).toBe('catppuccin-latte');
    h.releaseRead();
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('dracula'),
    );
  },
);
