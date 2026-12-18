import { accountSettingsRows } from '@inkeep/openknowledge-core/public-api';
import { screen, waitFor, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { openPersonalSettingsPage } from './personal-settings-page.test-helper';

const koCatalogGate = vi.hoisted(() => Promise.withResolvers<void>());

vi.mock('@/locales/ko/messages.json', async () => {
  await koCatalogGate.promise;
  return await vi.importActual('@/locales/ko/messages.json');
});

type SettingsPage = Awaited<ReturnType<typeof openPersonalSettingsPage>>;

async function openLanguageMenu(settings: SettingsPage, label: string) {
  await settings.user.click(await screen.findByRole('combobox', { name: label }));
  return within(await screen.findByRole('listbox'));
}

function successToastTitles(): string[] {
  return shownNotices()
    .filter(({ type }) => type === 'success')
    .flatMap(({ title }) => (title ? [title] : []));
}

test.each([
  {
    option: 'español',
    locale: 'es',
    label: 'Idioma',
    heading: 'Apariencia y edición',
    holdCatalog: false,
  },
  {
    option: '한국어',
    locale: 'ko',
    label: '언어',
    heading: '모양 및 편집',
    holdCatalog: true,
  },
])(
  'picking $option translates the page and the account reads it back',
  async ({ option, locale, label, heading, holdCatalog }) => {
    onTestFinished(() => {
      if (holdCatalog) koCatalogGate.resolve();
    });
    const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'en' });
    const menu = await openLanguageMenu(settings, 'Language');
    await settings.user.click(menu.getByRole('option', { name: option }));

    await settings.settled();
    if (holdCatalog) {
      expect(document.documentElement).toHaveAttribute('lang', 'en');
      expect(await screen.findByText(`Language set to ${option}`)).toBeVisible();
      expect(screen.queryByText('언어이(가) 한국어(으)로 설정됨')).toBeNull();
      koCatalogGate.resolve();
    }
    await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', locale));
    expect(screen.getByRole('heading', { name: heading, level: 1 })).toBeVisible();
    expect(screen.getByRole('combobox', { name: label })).toHaveTextContent(option);
    const confirmation =
      locale === 'es' ? 'Idioma establecido en español' : '언어이(가) 한국어(으)로 설정됨';
    expect(await screen.findByText(confirmation, {}, { timeout: 4000 })).toBeVisible();
    expect(screen.queryByText(`Language set to ${option}`)).toBeNull();
    expect((await settings.fake.accountSettings()).settings['appearance.language']).toMatchObject({
      value: locale,
      source: 'chosen',
    });
    await settings.refresh();
    expect(document.documentElement).toHaveAttribute('lang', locale);
  },
);

test('a second Word wrap save after a language change replaces the first confirmation', async () => {
  const settings = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'en',
    'editor.wordWrap': true,
  });
  const wordWrap = await screen.findByRole('switch', { name: 'Word wrap' });

  await settings.user.click(wordWrap);
  await settings.settled();
  await waitFor(() => expect(successToastTitles()).toContain('Word wrap turned off'));
  expect(successToastTitles().filter((title) => title === 'Word wrap turned off')).toHaveLength(1);

  const menu = await openLanguageMenu(settings, 'Language');
  await settings.user.click(menu.getByRole('option', { name: 'español' }));
  await settings.settled();
  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'es'));

  const translatedWordWrap = await screen.findByRole('switch', { name: 'Ajuste de línea' });
  await settings.user.click(translatedWordWrap);
  await settings.settled();
  await screen.findByText('Ajuste de línea activado');

  expect(successToastTitles()).not.toContain('Word wrap turned off');
});

test('a held language save shows one confirmation after the language changes', async () => {
  const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'en' });
  const held = settings.holdNextChange();
  try {
    const menu = await openLanguageMenu(settings, 'Language');
    await settings.user.click(menu.getByRole('option', { name: 'español' }));
    await held.reached;
    await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'es'));
  } finally {
    held.release();
  }

  await settings.settled();
  await waitFor(() => expect(successToastTitles()).toContain('Idioma establecido en español'));
  expect(
    successToastTitles().filter((title) => title === 'Idioma establecido en español'),
  ).toHaveLength(1);
});

test('picking System hands the language back to the browser', async () => {
  await import('@/locales/zh-Hans/messages.json');
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  onTestFinished(() => languages.mockRestore());
  const settings = await openPersonalSettingsPage('Cloud web', {
    'appearance.language': 'zh-Hans',
  });
  const menu = await openLanguageMenu(settings, '语言');
  expect(document.documentElement).toHaveAttribute('lang', 'zh-Hans');
  await settings.user.click(menu.getByRole('option', { name: '跟随系统' }));

  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'en'));
  expect(screen.getByRole('combobox', { name: 'Language' })).toHaveTextContent('System');
  await settings.settled();
  expect(await screen.findByText('Language set to System', {}, { timeout: 4000 })).toBeVisible();
  expect((await settings.fake.accountSettings()).settings['appearance.language']).toMatchObject({
    value: 'system',
    source: 'chosen',
  });
});

test('offers every locale whose layout is finished, each named in itself', async () => {
  const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'en' });
  const menu = await openLanguageMenu(settings, 'Language');
  expect(menu.getAllByRole('option').map((option) => option.textContent?.trim())).toEqual([
    'System',
    'English',
    '简体中文',
    '繁體中文',
    'हिन्दी',
    'español',
    'français',
    'বাংলা',
    'português (Brasil)',
    'Indonesia',
    '한국어',
    'polski',
    'русский',
  ]);
});

test('a language this version does not recognize puts the system language in effect, shows the menu with nothing picked, and saves a language picked next', async () => {
  await import('@/locales/es/messages.json');
  const languages = vi.spyOn(navigator, 'languages', 'get').mockReturnValue(['en-US']);
  onTestFinished(() => languages.mockRestore());
  const settings = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'es' });
  await screen.findByRole('combobox', { name: 'Idioma' });
  expect(document.documentElement).toHaveAttribute('lang', 'es');
  const answer = await settings.fake.accountSettings();
  settings.fake.replaceEveryAnswer('me.settings.get', {
    ...answer,
    settings: {
      ...accountSettingsRows(answer),
      'appearance.language': {
        value: 'de',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  await settings.refresh();

  await waitFor(() => expect(document.documentElement).toHaveAttribute('lang', 'en'));
  const language = await screen.findByRole('combobox', {
    name: 'Language',
    description: /This version of OpenKnowledge doesn't recognize the saved value/,
  });
  expect(language).toHaveTextContent('Choose a value');

  const menu = await openLanguageMenu(settings, 'Language');
  await settings.user.click(menu.getByRole('option', { name: 'español' }));
  await settings.settled();
  expect(settings.writes).toEqual([{ set: { 'appearance.language': 'es' } }]);
});
