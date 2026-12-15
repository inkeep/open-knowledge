import { screen, within } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { expectToastExpiresIn } from '@/components/ui/base-toast.test-helper';
import { COLOR_THEMES } from '@/lib/color-themes';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
} from '@/settings/sections/personal-settings-page.test-helper';

async function create(name: string) {
  await userEvent.click(await screen.findByRole('button', { name: 'Create new theme' }));
  const dialog = await screen.findByRole('dialog', { name: 'Name your theme' });
  await userEvent.fill(within(dialog).getByLabelText('Theme name'), name);
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create & edit' }));
  return screen.findByRole('region', { name: `Editing ${name}` });
}

test.each(PERSONAL_PAGE_HOSTS)(
  '%s creates a theme from the active palette, assigns its slot and opens its editor',
  async (host) => {
    const h = await openPersonalSettingsPage(host, {
      'appearance.theme': 'dark',
      'appearance.language': 'en',
      'appearance.colorThemeDark': 'dracula',
    });
    await h.user.click(await screen.findByRole('button', { name: 'Change color themes' }));
    const editor = await create('Lagoon');
    await vi.waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
    await h.settled();
    expect(h.writes).toEqual([{ set: { 'appearance.colorThemeDark': 'saved-lagoon' } }]);
    await vi.waitFor(() =>
      expect(document.documentElement.getAttribute('data-color-theme')).toBe('saved-lagoon'),
    );
    const dracula = COLOR_THEMES.find(({ id }) => id === 'dracula');
    if (dracula?.scheme === undefined) throw new Error('The Dracula fixture needs a palette');
    const created =
      h.desktop === undefined
        ? h.fake.requests.find(({ operation }) => operation === 'me.settings.themes.create')?.body
        : h.desktop.endpoint.personalThemes.list().items.find(({ id }) => id === 'saved-lagoon');
    expect(created).toMatchObject({
      scheme: { name: 'Lagoon', variant: dracula.scheme.variant, palette: dracula.scheme.palette },
    });
    await h.user.click(screen.getByRole('button', { name: /^Done$/ }));
    await create('Dawn');
    expect(await screen.findByRole('group', { name: 'Lagoon' })).toBeVisible();
    expect(await screen.findByRole('group', { name: 'Dawn' })).toBeVisible();
  },
);

const oceanSeed = COLOR_THEMES.find(({ id }) => id === 'catppuccin-latte')?.scheme;
if (oceanSeed === undefined) throw new Error('The Ocean fixture needs a light palette');
const OCEAN = { id: 'saved-ocean', scheme: { ...oceanSeed, name: 'Ocean' } };

async function desktopGallery() {
  const h = await openPersonalSettingsPage(
    'desktop',
    {
      'appearance.theme': 'light',
      'appearance.language': 'en',
      'appearance.colorThemeLight': 'saved-ocean',
    },
    true,
    { themes: [OCEAN] },
  );
  if (h.desktop === undefined) throw new Error('The gallery requires the desktop stand-in');
  return { ...h, endpoint: h.desktop.endpoint };
}

async function expandGallery() {
  await userEvent.click(await screen.findByRole('button', { name: 'Change color themes' }));
  return screen.findByRole('group', { name: 'Color theme' });
}

test('the gallery explains unusable records while keeping built-ins', async () => {
  const h = await desktopGallery();
  h.endpoint.answerLocal('me.settings.themes.list', () => ({
    items: [],
    unusable: [
      { id: 'saved-broken', reason: 'invalid', createdAt: null },
      { id: 'saved-enormous', reason: 'unreadable', createdAt: null },
    ],
    nextCursor: null,
  }));
  await expandGallery();
  const broken = await screen.findByRole('group', { name: 'broken' });
  expect(broken).toMatchTextContent('This isn’t a usable base16 theme');
  expect(within(broken).queryByRole('button')).toBeNull();
  expect(await screen.findByRole('group', { name: 'enormous' })).toMatchTextContent(
    'This theme couldn’t be read',
  );
  expect(screen.getByRole('group', { name: 'Dracula' })).toBeVisible();
});

test('reopening the gallery refreshes the saved themes and closes its editor', async () => {
  const h = await desktopGallery();
  await expandGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Ocean' }));
  await screen.findByRole('region', { name: 'Editing Ocean' });
  await h.endpoint.personalThemes.create(
    new Request('https://local.test/v1/local/me/settings/themes', {
      method: 'POST',
      body: JSON.stringify({
        schemaVersion: 1,
        name: 'Harbor',
        scheme: { ...OCEAN.scheme, name: 'Harbor' },
      }),
    }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Change color themes' }));
  await vi.waitFor(() => expect(screen.queryByRole('group', { name: 'Color theme' })).toBeNull());
  await expandGallery();
  expect(await screen.findByRole('group', { name: 'Harbor' })).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Editing Ocean' })).toBeNull();
});

test('deleting an assigned theme offers undo and restoring it brings back its palette', async () => {
  const h = await desktopGallery();
  await expandGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Delete Ocean' }));
  await vi.waitFor(() => expect(screen.queryByRole('group', { name: 'Ocean' })).toBeNull());
  expect(h.endpoint.personalThemes.list().items).toEqual([]);
  const deleted = page.getByRole('dialog', { name: 'Deleted Ocean.' });
  await expect.element(deleted).toBeVisible();
  await deleted.getByRole('button', { name: 'Undo' }).click();
  expect(await screen.findByRole('group', { name: 'Ocean' })).toBeVisible();
  expect(h.endpoint.personalThemes.list().items[0]?.scheme).toEqual(OCEAN.scheme);
  await expect.element(deleted).not.toBeInTheDocument();
});

test('the theme deletion offers Undo for twelve seconds of active reading time', async ({
  onTestFinished,
}) => {
  await desktopGallery();
  await expandGallery();
  await commands.parkPointerOutsideViewport();
  const remove = await screen.findByRole('button', { name: 'Delete Ocean' });
  remove.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  await userEvent.keyboard('{Enter}');
  const deleted = page.getByRole('dialog', { name: 'Deleted Ocean.' });
  await expect.element(deleted).toBeVisible();
  expect(deleted.getByRole('button', { name: 'Undo' }).element()).toBeVisible();
  await expectToastExpiresIn(deleted, 12_000);
});

test('a refused deletion keeps the saved theme visible and reports the failure', async () => {
  const h = await desktopGallery();
  h.endpoint.answerLocal('me.settings.themes.delete', () =>
    Response.json(
      { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
      { status: 503 },
    ),
  );
  await expandGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Delete Ocean' }));
  expect(
    await screen.findByRole('dialog', { name: 'Couldn’t delete Ocean. Try again.', exact: true }),
  ).toBeVisible();
  expect(screen.getByRole('group', { name: 'Ocean' })).toBeVisible();
});

test.each([
  {
    status: 409,
    code: 'CONFLICT',
    message: 'Couldn’t restore Ocean. That name is already in use.',
  },
  { status: 503, code: 'SERVICE_UNAVAILABLE', message: 'Couldn’t restore Ocean. Try again.' },
])(
  'an undo answered $status leaves the deleted theme removed and explains why',
  async ({ status, code, message }) => {
    const h = await desktopGallery();
    await expandGallery();
    await userEvent.click(await screen.findByRole('button', { name: 'Delete Ocean' }));
    await screen.findByRole('button', { name: 'Undo' });
    h.endpoint.answerLocal('me.settings.themes.create', () =>
      Response.json({ defined: false, code, message: 'Refused' }, { status }),
    );
    await userEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('dialog', { name: message, exact: true })).toBeVisible();
    expect(screen.queryByRole('group', { name: 'Ocean' })).toBeNull();
  },
);

test('an empty create stays open, explains the required name and focuses it', async () => {
  const h = await desktopGallery();
  await expandGallery();
  await userEvent.click(screen.getByRole('button', { name: 'Create new theme' }));
  const dialog = await screen.findByRole('dialog', { name: 'Name your theme' });
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create & edit' }));
  expect(await within(dialog).findByText('Enter a name for this theme.')).toBeVisible();
  expect(within(dialog).getByLabelText('Theme name')).toHaveFocus();
  expect(h.endpoint.personalThemes.list().items).toHaveLength(1);
});

test.each([
  { status: 409, code: 'CONFLICT', message: 'A saved theme already uses this name.' },
  { status: 400, code: 'BAD_REQUEST', message: 'Enter a valid theme name.' },
])(
  'a create answered $status keeps the entered name and shows the error',
  async ({ status, code, message }) => {
    const h = await desktopGallery();
    h.endpoint.answerLocal('me.settings.themes.create', () =>
      Response.json({ defined: false, code, message: 'Refused' }, { status }),
    );
    await expandGallery();
    await userEvent.click(screen.getByRole('button', { name: 'Create new theme' }));
    const dialog = await screen.findByRole('dialog', { name: 'Name your theme' });
    const name = within(dialog).getByLabelText('Theme name');
    await userEvent.fill(name, 'Ocean');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Create & edit' }));
    expect(await within(dialog).findByText(message)).toBeVisible();
    expect(name).toHaveValue('Ocean');
    expect(name).toHaveFocus();
  },
);

test('Cloud web keeps the name dialog open and says a full account cannot keep another theme', async () => {
  const h = await openPersonalSettingsPage('Cloud web', { 'appearance.language': 'en' });
  h.fake.failNext('me.settings.themes.create', {
    status: 409,
    message:
      'You have 500 themes, the most an account can keep. Delete one before creating another.',
    data: { reason: 'account_limit', limit: 'themes', maximum: 500, retryable: false },
  });
  await expandGallery();
  await userEvent.click(screen.getByRole('button', { name: 'Create new theme' }));
  const dialog = await screen.findByRole('dialog', { name: 'Name your theme' });
  await userEvent.fill(within(dialog).getByLabelText('Theme name'), 'Lagoon');
  await userEvent.click(within(dialog).getByRole('button', { name: 'Create & edit' }));
  expect(
    await within(dialog).findByText(
      'You have the most saved themes an account can keep. Delete one before creating another.',
    ),
  ).toBeVisible();
  expect(within(dialog).queryByText('A saved theme already uses this name.')).toBeNull();
});

test("Done closes a saved theme's editor and puts focus back on that theme's pencil", async () => {
  await desktopGallery();
  await expandGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Ocean' }));
  const editor = await screen.findByRole('region', { name: 'Editing Ocean' });
  await vi.waitFor(() => expect(editor.contains(document.activeElement)).toBe(true));
  const done = within(editor).getByRole('button', { name: 'Done' });
  done.focus();
  expect(done).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() =>
    expect(screen.queryByRole('region', { name: 'Editing Ocean' })).toBeNull(),
  );
  expect(screen.getByRole('button', { name: 'Edit Ocean' })).toHaveFocus();
});

test('editing the active saved theme paints and saves the entered palette', async () => {
  const h = await desktopGallery();
  await expandGallery();
  await userEvent.click(await screen.findByRole('button', { name: 'Edit Ocean' }));
  const editor = await screen.findByRole('region', { name: 'Editing Ocean' });
  const palette = { ...OCEAN.scheme.palette, base00: '#abcdef' };
  await userEvent.fill(
    within(editor).getByLabelText('Paste a base16 theme'),
    JSON.stringify({ ...OCEAN.scheme, palette }),
  );
  await userEvent.tab();
  await vi.waitFor(() =>
    expect(h.endpoint.personalThemes.list().items[0]?.scheme.palette.base00).toBe('#abcdef'),
  );
  expect(document.getElementById('ok-saved-theme')?.textContent).toContain(
    '--background: #abcdef;',
  );
});

test('an empty library still shows the built-in palettes and the create control', async () => {
  await openPersonalSettingsPage('desktop', { 'appearance.language': 'en' });
  const grid = await expandGallery();
  expect(within(grid).getAllByRole('group')).toHaveLength(COLOR_THEMES.length);
  expect(screen.getByRole('button', { name: 'Create new theme' })).toBeVisible();
});

test('retrying a failed list shows the saved themes and clears the error', async ({ signal }) => {
  const h = await desktopGallery();
  let retryClicked = false;
  h.endpoint.answerLocal('me.settings.themes.list', () =>
    retryClicked
      ? h.endpoint.personalThemes.list()
      : Response.json(
          { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'Unavailable' },
          { status: 503 },
        ),
  );
  await expandGallery();
  const alert = await screen.findByRole('alert');
  expect(alert).toMatchTextContent('Saved themes couldn’t load.');
  const retry = within(alert).getByRole('button', { name: 'Try again' });
  retry.addEventListener(
    'click',
    () => {
      retryClicked = true;
    },
    { once: true, signal },
  );
  await userEvent.click(retry);
  expect(await screen.findByRole('group', { name: 'Ocean' })).toBeVisible();
  await vi.waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
});
