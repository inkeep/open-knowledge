import { BASE16_SLOT_ROLES, parseBase16Scheme } from '@inkeep/openknowledge-core';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { act, screen, within } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { DEFAULT_CUSTOM_SCHEME } from '@/lib/color-themes';
import { clients } from '@/lib/data/clients/installed-clients';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { openPersonalSettingsPage } from '@/settings/sections/personal-settings-page.test-helper';

const ACTIVE = { ...DEFAULT_CUSTOM_SCHEME, name: 'Active' };
const SECOND = {
  ...DEFAULT_CUSTOM_SCHEME,
  name: 'Second',
  palette: { ...DEFAULT_CUSTOM_SCHEME.palette, base00: '#bbbbbb' },
};

async function renderEditor() {
  const viewport = { width: innerWidth, height: innerHeight };
  onTestFinished(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(1280, 900);
  const h = await openPersonalSettingsPage(
    'Cloud web',
    {
      'appearance.theme': 'light',
      'appearance.language': 'en',
      'appearance.colorThemeLight': 'saved-active',
    },
    true,
    {
      themes: [
        { id: 'saved-active', scheme: ACTIVE },
        { id: 'saved-second', scheme: SECOND },
      ],
    },
  );
  await userEvent.click(await screen.findByRole('button', { name: 'Change color themes' }));
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Active' }));
  const editor = await screen.findByRole('region', { name: 'Editing Active' });
  const api = clients().account({
    server: location.origin as CloudServer,
    accountId: SETTINGS_API_ACCOUNT.id,
  }).api;
  return {
    ...h,
    editor,
    api,
    stored: async () =>
      (await api.me.settings.themes.list({})).items.find(({ id }) => id === 'saved-active')?.scheme,
  };
}

function hex(editor: HTMLElement) {
  return within(editor).getByRole('textbox', { name: 'base00 hex value' });
}

async function editHex(editor: HTMLElement, value: string, commit = true) {
  await userEvent.fill(hex(editor), value);
  if (commit) await userEvent.tab();
}

function paste(editor: HTMLElement, text: string) {
  const data = new DataTransfer();
  data.setData('text/plain', text);
  act(() => {
    within(editor)
      .getByLabelText('Import a base16 theme')
      .dispatchEvent(
        new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }),
      );
  });
}

async function saved(editor: HTMLElement) {
  await within(editor).findByText('Changes saved automatically.');
}

test('the editor names its region and exposes sixteen described swatches with one colour editor', async () => {
  const h = await renderEditor();
  expect(within(h.editor).getAllByRole('button', { name: /^Select base/ })).toHaveLength(16);
  expect(h.editor.querySelectorAll('input[type="color"]')).toHaveLength(1);
  expect(within(h.editor).getAllByRole('textbox', { name: /hex value$/ })).toHaveLength(1);
  for (const slot of ['base09', 'base0D'] as const) {
    expect(
      within(h.editor).getByRole('button', { name: `Select ${slot} — ${BASE16_SLOT_ROLES[slot]}` }),
    ).toBeVisible();
  }
});

test('the import box opens empty and says it overwrites the theme and where to export it', async () => {
  const h = await renderEditor();
  const box = within(h.editor).getByRole('textbox', { name: 'Import a base16 theme' });
  expect(box).toHaveValue('');
  expect(box).toHaveAccessibleDescription(
    'Paste YAML or JSON in either base16 layout to overwrite this theme. Use Copy as YAML to export it. Browse hundreds of themes',
  );
});

test('invalid hex stays in the field with an associated error and sends no update', async () => {
  const h = await renderEditor();
  await editHex(h.editor, '#12');
  expect(hex(h.editor)).toHaveValue('#12');
  expect(hex(h.editor)).toHaveAttribute('aria-invalid', 'true');
  const error = within(h.editor).getByTestId('custom-theme-hex-error-base00');
  expect(hex(h.editor)).toHaveAttribute('aria-describedby', error.id);
  expect(
    h.fake.requests.filter(({ operation }) => operation === 'me.settings.themes.replace'),
  ).toEqual([]);
});

test('a valid draft previews immediately and reset stores the default colours with the theme name', async () => {
  const h = await renderEditor();
  await editHex(h.editor, '#224466', false);
  expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
    '--background: #224466;',
  );
  await userEvent.tab();
  await saved(h.editor);
  expect((await h.stored())?.palette.base00).toBe('#224466');
  await userEvent.click(within(h.editor).getByRole('button', { name: /^Reset$/ }));
  await vi.waitFor(async () =>
    expect((await h.stored())?.palette).toEqual(DEFAULT_CUSTOM_SCHEME.palette),
  );
  expect((await h.stored())?.name).toBe('Active');
});

test('pasting a scheme stores all its colours and metadata and updates the selected slot', async () => {
  const h = await renderEditor();
  const imported = {
    ...ACTIVE,
    author: 'Scheme Author',
    palette: { ...ACTIVE.palette, base00: '#0f1419', base0D: '#59c2ff' },
  };
  paste(h.editor, JSON.stringify(imported));
  await saved(h.editor);
  expect(await h.stored()).toEqual(imported);
  expect(hex(h.editor)).toHaveValue('#0f1419');
  await userEvent.click(within(h.editor).getByRole('button', { name: /^Select base0D / }));
  expect(within(h.editor).getByRole('textbox', { name: 'base0D hex value' })).toHaveValue(
    '#59c2ff',
  );
});

test('an invalid paste reports an error without saving and editing the paste clears it', async () => {
  const h = await renderEditor();
  paste(h.editor, 'not a scheme');
  expect(await within(h.editor).findByTestId('custom-theme-import-error')).toBeVisible();
  expect(
    h.fake.requests.filter(({ operation }) => operation === 'me.settings.themes.replace'),
  ).toEqual([]);
  await userEvent.fill(within(h.editor).getByLabelText('Import a base16 theme'), 'name: Active');
  expect(within(h.editor).queryByTestId('custom-theme-import-error')).toBeNull();
});

test('copying a swatch and copying YAML use the selected value and the whole scheme', async () => {
  const h = await renderEditor();
  const written: string[] = [];
  const copy = vi.spyOn(navigator.clipboard, 'writeText').mockImplementation(async (text) => {
    written.push(text);
  });
  onTestFinished(() => copy.mockRestore());
  await userEvent.click(within(h.editor).getByRole('button', { name: /^Select base0D / }));
  await userEvent.click(within(h.editor).getByRole('button', { name: /^Copy$/ }));
  expect(written[0]).toBe(ACTIVE.palette.base0D);
  await userEvent.click(within(h.editor).getByRole('button', { name: 'Copy as YAML' }));
  const parsed = parseBase16Scheme(written[1] ?? '');
  expect(parsed.ok).toBe(true);
  if (parsed.ok) expect(parsed.scheme.palette).toEqual(ACTIVE.palette);
  expect(within(h.editor).getByRole('link', { name: 'Browse hundreds of themes' })).toHaveAttribute(
    'href',
    'https://github.com/tinted-theming/schemes',
  );
});

test('hover and keyboard focus highlight the preview surfaces the selected slot drives', async () => {
  const h = await renderEditor();
  const swatch = within(h.editor).getByRole('button', { name: /^Select base0B / });
  await userEvent.hover(swatch);
  expect(h.editor.querySelectorAll('[data-lit="true"][data-slot="base0B"]').length).toBeGreaterThan(
    0,
  );
  await userEvent.hover(within(h.editor).getByRole('heading'));
  act(() => swatch.focus());
  expect(h.editor.querySelectorAll('[data-lit="true"][data-slot="base0B"]').length).toBeGreaterThan(
    0,
  );
});

test('the newest queued edit stays saving until its own response and stores both edits', async () => {
  const h = await renderEditor();
  const first = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
  const second = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
  onTestFinished(() => {
    first.release();
    second.release();
  });
  await editHex(h.editor, '#112233');
  await first.reached;
  await userEvent.click(within(h.editor).getByRole('button', { name: /^Select base01 / }));
  await userEvent.fill(
    within(h.editor).getByRole('textbox', { name: 'base01 hex value' }),
    '#223344',
  );
  await userEvent.tab();
  first.release();
  await second.reached;
  expect(within(h.editor).getByText('Saving changes…')).toBeVisible();
  expect(within(h.editor).queryByText('Changes saved automatically.')).toBeNull();
  second.release();
  await saved(h.editor);
  expect((await h.stored())?.palette).toMatchObject({ base00: '#112233', base01: '#223344' });
});

test('a failed autosave restores the painted palette and a later edit can save', async () => {
  const h = await renderEditor();
  h.fake.failNext('me.settings.themes.replace', { status: 503 });
  await editHex(h.editor, '#112233');
  await within(h.editor).findByText('Couldn’t save changes. Try editing a color again.');
  expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
    `--background: ${ACTIVE.palette.base00};`,
  );
  await editHex(h.editor, '#445566');
  await saved(h.editor);
  expect((await h.stored())?.palette.base00).toBe('#445566');
});

test('a failed old autosave does not repaint a newly selected palette', async () => {
  const h = await renderEditor();
  const held = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
  onTestFinished(() => held.release());
  h.fake.failNext('me.settings.themes.replace', { status: 503 });
  await editHex(h.editor, '#112233');
  await held.reached;
  await userEvent.click(screen.getByRole('button', { name: 'Use Dracula as the light theme' }));
  await h.settled();
  held.release();
  await within(h.editor).findByText('Couldn’t save changes. Try editing a color again.');
  expect(document.documentElement.getAttribute('data-color-theme')).toBe('dracula');
});

test('a newer uncommitted draft survives an older autosave response', async () => {
  const h = await renderEditor();
  const held = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
  onTestFinished(() => held.release());
  await editHex(h.editor, '#112233');
  await held.reached;
  await editHex(h.editor, '#445566', false);
  held.release();
  await vi.waitFor(async () => expect((await h.stored())?.palette.base00).toBe('#112233'));
  expect(hex(h.editor)).toHaveValue('#445566');
  await userEvent.tab();
  await saved(h.editor);
  expect((await h.stored())?.palette.base00).toBe('#445566');
});

test('pending drafts stay with their saved theme when switching editors', async () => {
  const h = await renderEditor();
  const held = h.fake.hold('me.settings.themes.replace', { phase: 'request' });
  onTestFinished(() => held.release());
  await editHex(h.editor, '#112233');
  await held.reached;
  await userEvent.click(screen.getByRole('button', { name: 'Edit Second' }));
  const second = await screen.findByRole('region', { name: 'Editing Second' });
  expect(hex(second)).toHaveValue('#bbbbbb');
  await userEvent.click(screen.getByRole('button', { name: 'Edit Active' }));
  const active = await screen.findByRole('region', { name: 'Editing Active' });
  expect(hex(active)).toHaveValue('#112233');
  held.release();
  await saved(active);
  await userEvent.click(within(active).getByRole('button', { name: 'Done' }));
  expect(screen.queryByRole('region', { name: 'Editing Active' })).toBeNull();
});
