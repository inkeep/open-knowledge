import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider, useTheme } from 'next-themes';
import { afterEach, expect, test } from 'vitest';
import { dynamicActivate } from '@/lib/activate-locale';
import { i18n } from '@/lib/i18n';
import { useSlidePreviewCopy } from './use-slide-preview-copy';

function CopyProbe() {
  const copy = useSlidePreviewCopy();
  const { setTheme } = useTheme();
  return (
    <>
      <output data-testid="preview-copy">{JSON.stringify(copy)}</output>
      <button type="button" onClick={() => setTheme('dark')}>
        Dark
      </button>
      <button type="button" onClick={() => setTheme('light')}>
        Light
      </button>
    </>
  );
}

afterEach(async () => {
  cleanup();
  localStorage.removeItem('ok-slide-preview-copy-test');
  await act(() => dynamicActivate('en'));
});

test('compiled native presentation copy follows real locale and theme changes without a prop update', async () => {
  render(
    <I18nProvider i18n={i18n}>
      <ThemeProvider
        defaultTheme="light"
        enableSystem={false}
        storageKey="ok-slide-preview-copy-test"
      >
        <CopyProbe />
      </ThemeProvider>
    </I18nProvider>,
  );
  const copy = () => JSON.parse(screen.getByTestId('preview-copy').textContent ?? '{}');
  await waitFor(() =>
    expect(copy()).toMatchObject({ locale: 'en', direction: 'ltr', colorScheme: 'light' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Dark' }));
  await waitFor(() => expect(copy().colorScheme).toBe('dark'));
  await act(() => dynamicActivate('ar'));
  expect(copy()).toMatchObject({ locale: 'ar', direction: 'rtl', colorScheme: 'dark' });
  fireEvent.click(screen.getByRole('button', { name: 'Light' }));
  await waitFor(() => expect(copy().colorScheme).toBe('light'));
});
