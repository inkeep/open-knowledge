import { screen, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { toast } from '@/lib/toast';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
} from './personal-settings-page.test-helper';

const VALUES = {
  'appearance.theme': 'light',
  'appearance.language': 'es',
  'editor.wordWrap': false,
  'editor.previewTabs': true,
};

async function dismissToasts() {
  toast.clearAll();
  await vi.waitFor(() =>
    expect(
      document.querySelector('[data-slot="toast-viewport"] [data-slot="notice-card"]'),
    ).toBeNull(),
  );
}

test.each(PERSONAL_PAGE_HOSTS)(
  '%s shows the four personal settings and changes only the picked setting',
  async (host) => {
    const h = await openPersonalSettingsPage(host, VALUES);
    await expect.element(page.getByRole('radio', { name: 'Claro', exact: true })).toBeChecked();
    await expect
      .element(await screen.findByRole('combobox', { name: 'Idioma' }))
      .toMatchTextContent('español');
    await expect
      .element(await screen.findByRole('switch', { name: 'Ajuste de línea' }))
      .not.toBeChecked();
    await expect
      .element(await screen.findByRole('switch', { name: 'Pestañas de vista previa' }))
      .toBeChecked();
    await expect.element(await screen.findByText('Se sincroniza con tu cuenta.')).toBeVisible();
    const sections = within(screen.getByRole('main')).getAllByRole('region');
    expect(sections).toHaveLength(3);
    expect(sections[1]).toHaveAccessibleName('Idioma');
    expect(sections[2]).toHaveAccessibleName('Editor');
    await h.user.click(screen.getByRole('radio', { name: 'Oscuro' }));
    await expect.element(await screen.findByRole('radio', { name: 'Oscuro' })).toBeChecked();
    await h.settled();
    await dismissToasts();
    await h.user.click(screen.getByRole('combobox', { name: 'Idioma' }));
    await h.user.click(screen.getByRole('option', { name: 'English' }));
    await expect
      .element(await screen.findByRole('combobox', { name: 'Language' }))
      .toMatchTextContent('English');
    await h.settled();
    await dismissToasts();
    await h.user.click(screen.getByRole('switch', { name: 'Word wrap' }));
    await expect.element(await screen.findByRole('switch', { name: 'Word wrap' })).toBeChecked();
    await h.settled();
    await dismissToasts();
    await h.user.click(screen.getByRole('switch', { name: 'Preview tabs' }));
    await expect
      .element(await screen.findByRole('switch', { name: 'Preview tabs' }))
      .not.toBeChecked();
    await h.settled();
    expect(h.writes).toEqual([
      { set: { 'appearance.theme': 'dark' } },
      { set: { 'appearance.language': 'en' } },
      { set: { 'editor.wordWrap': true } },
      { set: { 'editor.previewTabs': false } },
    ]);
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s restores the saved value and reports a refused change',
  async (host) => {
    const h = await openPersonalSettingsPage(host, { 'appearance.theme': 'light' });
    await expect.element(await screen.findByRole('radio', { name: 'Light' })).toBeChecked();
    h.refuseNextChange();
    await h.user.click(screen.getByRole('radio', { name: 'Dark' }));
    await h.settled();
    await expect.element(await screen.findByRole('radio', { name: 'Light' })).toBeChecked();
    await expect.element(await screen.findByRole('main')).toMatchTextContent('Not saved');
    expect(h.writes).toEqual([{ set: { 'appearance.theme': 'dark' } }]);
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s renders an entry that cannot change as text while the others remain controls',
  async (host) => {
    const h = await openPersonalSettingsPage(host, { 'appearance.language': 'es' });
    await expect
      .element(await screen.findByRole('combobox', { name: 'Idioma' }))
      .toMatchTextContent('español');
    if (host === 'Cloud web') {
      const answer = await h.fake.accountSettings();
      const settings = answer.settings;
      h.fake.replaceEveryAnswer('me.settings.get', {
        savedThemesInUse: [],
        settings: {
          ...settings,
          'appearance.language': {
            ...settings['appearance.language'],
            capabilities: { change: { allowed: false, reasons: ['future_reason'] } },
          },
        },
      });
    } else
      h.setRead((answer) => ({
        ...answer,
        settings: {
          ...answer.settings,
          'appearance.language': {
            ...answer.settings['appearance.language'],
            capabilities: { change: { allowed: false, reasons: ['future_reason'] } },
          },
        },
      }));
    await h.refresh();
    await expect
      .element(await screen.findByRole('group', { name: 'Idioma' }))
      .toMatchTextContent('español');
    expect(screen.queryByRole('combobox', { name: 'Idioma' })).toBeNull();
    expect(screen.getByRole('radio', { name: 'Sistema' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'Ajuste de línea' })).toBeTruthy();
  },
);

test.each(PERSONAL_PAGE_HOSTS)(
  '%s shows the saved-settings time and read-only rows until a later read reaches the account',
  async (host) => {
    const asOf = '2026-11-16T14:35:00.000Z';
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(asOf));
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const h = await openPersonalSettingsPage(host, {
      ...VALUES,
      'appearance.theme': 'dark',
      'appearance.language': 'en',
    });
    await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
    if (host === 'Cloud web')
      h.fake.failNext('me.settings.get', { answer: 'none', applied: false });
    else
      h.setRead((answer) => ({
        ...answer,
        cloudUnreachable: { readAt: asOf },
        settings: Object.fromEntries(
          Object.entries(answer.settings).map(([name, entry]) => [
            name,
            {
              ...entry,
              capabilities: { change: { allowed: false, reasons: ['cloud_unreachable'] } },
            },
          ]),
        ) as typeof answer.settings,
      }));
    await h.refresh();
    const time = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(
      new Date(asOf),
    );
    await expect
      .element(await screen.findByRole('main'))
      .toMatchTextContent(`Using saved settings. Can't reach your account since ${time}.`);
    await expect
      .element(await screen.findByRole('group', { name: 'Theme' }))
      .toMatchTextContent('Dark');
    await expect
      .element(await screen.findByRole('group', { name: 'Language' }))
      .toMatchTextContent('English');
    await expect
      .element(await screen.findByRole('group', { name: 'Word wrap' }))
      .toMatchTextContent('Off');
    await expect
      .element(await screen.findByRole('group', { name: 'Preview tabs' }))
      .toMatchTextContent('On');
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByRole('switch')).toHaveAccessibleName("Follow the agent's edits");
    if (host === 'desktop') h.setRead((answer) => answer);
    await h.refresh();
    await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
    await expect.element(await screen.findByRole('combobox', { name: 'Language' })).toBeVisible();
    expect(screen.getAllByRole('switch')).toEqual([
      screen.getByRole('switch', { name: 'Word wrap' }),
      screen.getByRole('switch', { name: 'Preview tabs' }),
      screen.getByRole('switch', { name: "Follow the agent's edits" }),
    ]);
    await expect.element(await screen.findByText('Follows your account.')).toBeVisible();
  },
);

const UNUSABLE_ROWS = [
  { name: 'appearance.theme', label: 'Theme', role: 'radio', defaultName: 'System' },
  { name: 'appearance.language', label: 'Language', role: 'combobox', defaultName: 'Language' },
  { name: 'editor.wordWrap', label: 'Word wrap', role: 'switch', defaultName: 'Word wrap' },
  {
    name: 'editor.previewTabs',
    label: 'Preview tabs',
    role: 'switch',
    defaultName: 'Preview tabs',
  },
] as const;

for (const host of PERSONAL_PAGE_HOSTS) {
  test.each(UNUSABLE_ROWS)(
    `${host} explains an unusable $label value and its named Reset resets only that setting`,
    async ({ name, label, role, defaultName }) => {
      const h = await openPersonalSettingsPage(
        host,
        Object.fromEntries(UNUSABLE_ROWS.map((row) => [row.name, 'not a usable value'])),
      );
      const control = await screen.findByRole(role, { name: defaultName });
      if (role === 'combobox') expect(control).toMatchTextContent('System');
      else expect(control).toBeChecked();
      expect(
        screen.getAllByText("The saved value can't be used, so the default is in effect."),
      ).toHaveLength(UNUSABLE_ROWS.length);
      await h.user.click(screen.getByRole('button', { name: `Reset to default ${label}` }));
      await h.settled();
      expect(h.writes).toEqual([{ reset: [name] }]);
      expect(screen.queryByRole('button', { name: `Reset to default ${label}` })).toBeNull();
      expect(
        screen.getAllByText("The saved value can't be used, so the default is in effect."),
      ).toHaveLength(UNUSABLE_ROWS.length - 1);
    },
  );
}

test('a signed-out desktop window shows this device values with no account line and can change them', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    {
      'appearance.theme': 'dark',
      'appearance.language': 'en',
      'editor.wordWrap': false,
      'editor.previewTabs': false,
    },
    false,
  );
  await expect
    .element(await screen.findByRole('heading', { name: 'Appearance and editing', level: 1 }))
    .toBeVisible();
  await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  await expect
    .element(await screen.findByRole('combobox', { name: 'Language' }))
    .toMatchTextContent('English');
  expect(screen.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  expect(screen.getByRole('switch', { name: 'Preview tabs' })).not.toBeChecked();
  expect(screen.getByRole('main').innerText.toLowerCase()).not.toContain('account');
  expect(
    screen.queryByText("The saved value can't be used, so the default is in effect."),
  ).toBeNull();
  await h.user.click(screen.getByRole('radio', { name: 'Light' }));
  await h.settled();
  expect(screen.getByRole('radio', { name: 'Light' })).toBeChecked();
  expect(h.writes).toEqual([{ set: { 'appearance.theme': 'light' } }]);
});

test('a signed-out desktop window names an unreadable device file and shows view-only defaults', async () => {
  const h = await openPersonalSettingsPage(
    'desktop',
    { 'appearance.theme': 'dark', 'editor.wordWrap': false },
    false,
  );
  await expect.element(await screen.findByRole('radio', { name: 'Dark' })).toBeChecked();
  if (h.desktop === undefined) throw new Error('This test requires the desktop window');
  h.desktop.endpoint.personalSettings.setUnreadable({
    file: '/Users/ada/.openknowledge/settings.yml',
    message: 'Invalid YAML',
    line: 3,
    column: 2,
  });
  await h.refresh();
  await expect
    .element(await screen.findByText("This device's settings file can't be read"))
    .toBeVisible();
  await expect
    .element(await screen.findByRole('main'))
    .toMatchTextContent(
      'The defaults are in effect. Fix line 3, column 2 of /Users/ada/.openknowledge/settings.yml, or delete the file.',
    );
  expect(screen.getByRole('group', { name: 'Theme' })).toMatchTextContent('System');
  expect(screen.getByRole('group', { name: 'Language' })).toMatchTextContent('System');
  expect(screen.getByRole('group', { name: 'Word wrap' })).toMatchTextContent('On');
  expect(screen.getByRole('group', { name: 'Preview tabs' })).toMatchTextContent('On');
  expect(screen.queryByRole('radio')).toBeNull();
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.getByRole('switch')).toHaveAccessibleName("Follow the agent's edits");
  expect(screen.getByRole('main').innerText.toLowerCase()).not.toContain('account');
  expect(
    screen.queryByText("The saved value can't be used, so the default is in effect."),
  ).toBeNull();
});

test('a partial editor settings answer shows the answered switch and Follow the agent’s edits', async () => {
  const h = await openPersonalSettingsPage('desktop', { 'editor.wordWrap': false });
  await screen.findByRole('switch', { name: 'Preview tabs' });
  h.setRead((answer) => {
    const settings = { ...answer.settings };
    Reflect.deleteProperty(settings, 'editor.previewTabs');
    return { ...answer, settings };
  });
  await h.refresh();
  await vi.waitFor(() => expect(screen.queryByRole('switch', { name: 'Preview tabs' })).toBeNull());
  const editor = within(screen.getByRole('region', { name: 'Editor' }));
  expect(editor.getByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  expect(editor.getByRole('switch', { name: "Follow the agent's edits" })).toBeVisible();
});

test('a signed-out desktop window shows how to nest a misplaced editor setting', async () => {
  const h = await openPersonalSettingsPage('desktop', { 'editor.wordWrap': false }, false);
  await expect.element(await screen.findByRole('switch', { name: 'Word wrap' })).not.toBeChecked();
  h.setRead((answer) => ({
    ...answer,
    settings: {
      ...answer.settings,
      'editor.wordWrap': {
        value: true,
        source: 'misplaced',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  }));
  await h.refresh();
  await expect.element(screen.getByRole('switch', { name: 'Word wrap' })).toBeChecked();
  expect(screen.getByRole('switch', { name: 'Word wrap' })).toHaveAccessibleDescription(
    /editor.wordWrap is written as one key, so it isn't read. Write it nested instead: editor: \{ wordWrap: <value> \}/,
  );
});
