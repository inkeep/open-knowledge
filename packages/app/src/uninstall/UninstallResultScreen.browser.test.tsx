import { screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { i18n } from '@/lib/i18n';
import { LANGUAGE_CACHE_STORAGE_KEY } from '@/lib/use-apply-config-language';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { activateUninstallLocale } from './locale';
import { UninstallResultScreen } from './UninstallResultScreen';

test('renders the verified checklist with the app removal step still pending', () => {
  renderWithI18n(
    <UninstallResultScreen
      outcome="success"
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
      onRevealLog={vi.fn()}
    />,
  );

  expect(screen.getByRole('heading', { name: 'OpenKnowledge files were removed' })).toBeVisible();
  const items = screen.getAllByRole('listitem');
  expect(items.map((item) => item.textContent?.includes('Done.'))).toEqual([true, true, false]);
  expect(items[0]?.textContent).toContain(
    'Markdown files, SQLite brains and authored skills were left untouched.',
  );
  expect(items[2]?.textContent).toContain('To do.');
});

test('activates the handed-off language and keeps failure separate from success', async ({
  onTestFinished,
}) => {
  const { href } = window.location;
  const state: unknown = window.history.state;
  const locale = i18n.locale;
  const root = document.documentElement;
  const rootAttributes = ['lang', 'dir'].map((name) => [name, root.getAttribute(name)] as const);
  const cachedLanguage = localStorage.getItem(LANGUAGE_CACHE_STORAGE_KEY);
  onTestFinished(() => {
    window.history.replaceState(state, '', href);
    i18n.activate(locale);
    for (const [name, value] of rootAttributes) {
      if (value === null) root.removeAttribute(name);
      else root.setAttribute(name, value);
    }
    if (cachedLanguage === null) localStorage.removeItem(LANGUAGE_CACHE_STORAGE_KEY);
    else localStorage.setItem(LANGUAGE_CACHE_STORAGE_KEY, cachedLanguage);
  });

  const url = new URL(href);
  url.searchParams.set('locale', 'es');
  window.history.replaceState(state, '', url);
  await activateUninstallLocale();

  expect(i18n.locale).toBe('es');
  expect(root.lang).toBe('es');
  const props = { onConfirm: vi.fn(), onCancel: vi.fn(), onRevealLog: vi.fn() };
  const view = renderWithI18n(<UninstallResultScreen outcome="success" {...props} />);
  expect(
    screen.getByRole('heading', { name: 'Se eliminaron los archivos de OpenKnowledge' }),
  ).toBeVisible();
  expect(screen.getByRole('list')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Mostrar en el Finder' })).toBeVisible();

  view.rerender(<UninstallResultScreen outcome="failure" {...props} />);
  expect(screen.getByRole('heading', { name: 'La limpieza no terminó' })).toBeVisible();
  expect(screen.queryByRole('list')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mostrar en el Finder' })).toBeNull();
});
