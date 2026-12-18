import { parseBase16Scheme } from '@inkeep/openknowledge-core/theme/base16';
import { DEFAULT_CUSTOM_SCHEME } from '@inkeep/openknowledge-core/theme/custom-theme';
import type { SettingsTheme } from '@inkeep/openknowledge-core/user-settings-api';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent as driver } from 'vitest/browser';
import { ShellAccountSettings } from '@/cloud-web/ShellAccountSettings';
import { CustomThemeEditor } from '@/components/settings/CustomThemeEditor';
import { Button } from '@/components/ui/base-button';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { useSavedThemes } from '@/lib/saved-themes-client';

const PASTED_SCHEME = `system: "base16"
name: "Ayu Dark"
author: "A. Scheme Author"
variant: "dark"
palette:
  base00: "#0f1419"
  base01: "#131721"
  base02: "#272d38"
  base03: "#3e4b59"
  base04: "#bfbdb6"
  base05: "#e6e1cf"
  base06: "#e6e1cf"
  base07: "#f3f4f5"
  base08: "#f07178"
  base09: "#ff8f40"
  base0A: "#ffb454"
  base0B: "#b8cc52"
  base0C: "#95e6cb"
  base0D: "#59c2ff"
  base0E: "#d2a6ff"
  base0F: "#e6b673"
`;

const HARBOR_ID = 'saved-harbor';
const HARBOR_SCHEME: SettingsTheme['scheme'] = {
  ...DEFAULT_CUSTOM_SCHEME,
  name: 'Harbor',
};
const DOCK_ID = 'saved-dock';
const DOCK_SCHEME: SettingsTheme['scheme'] = {
  ...DEFAULT_CUSTOM_SCHEME,
  name: 'Dock',
};

let fake: SettingsApiFake;

function themeUpdates() {
  return fake.requests.filter(({ operation }) => operation === 'me.settings.themes.replace');
}

function EditorWithThemeChooser() {
  const { themes, selectThemeToEdit } = useSavedThemes();
  const loaded = themes.some((theme) => theme.id === HARBOR_ID);
  return (
    <>
      {loaded ? (
        <>
          <Button onClick={() => selectThemeToEdit(HARBOR_ID)}>Edit Harbor</Button>
          <Button onClick={() => selectThemeToEdit(DOCK_ID)}>Edit Dock</Button>
        </>
      ) : null}
      <CustomThemeEditor />
    </>
  );
}

function renderCloudEditorChooser(): typeof screen {
  fake = mountSettingsSection(
    () => (
      <ShellAccountSettings>
        <EditorWithThemeChooser />
      </ShellAccountSettings>
    ),
    {
      themes: [
        { id: HARBOR_ID, scheme: HARBOR_SCHEME },
        { id: DOCK_ID, scheme: DOCK_SCHEME },
      ],
    },
  ).fake;
  return screen;
}

async function renderEditor(): Promise<typeof screen> {
  const view = renderCloudEditorChooser();
  await driver.click(await view.findByRole('button', { name: 'Edit Harbor' }));
  await waitFor(() => {
    expect(view.getByTestId('custom-theme-import')).toBeTruthy();
  });
  return view;
}

const MANUAL_COPY_INSTRUCTION = /^Couldn't copy\. Select the text and press .+ to copy it\.$/;

function clipboardAccepts() {
  return vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
}

function clipboardRefuses() {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(document, 'execCommand').mockReturnValue(false);
  return vi
    .spyOn(navigator.clipboard, 'writeText')
    .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
}

function statusTexts(view: typeof screen): (string | null)[] {
  return view.getAllByRole('status').map((status) => status.textContent);
}

function recordStatusTexts(): readonly string[] {
  const seen: string[] = [];
  const observer = new MutationObserver(() => {
    for (const status of screen.queryAllByRole('status')) seen.push(status.textContent ?? '');
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true });
  onTestFinished(() => observer.disconnect());
  return seen;
}

function failureLine(): Element | null {
  return document.querySelector('p[aria-hidden="true"]');
}

function pastedPalette(text: string) {
  const parsed = parseBase16Scheme(text);
  if (!parsed.ok) throw new Error('the text is not a base16 theme');
  return { name: parsed.scheme.name, base00: parsed.scheme.palette.base00 };
}

async function pasteIntoImport(view: typeof screen, text: string): Promise<void> {
  await userEvent.click(view.getByTestId('custom-theme-import'));
  await userEvent.paste(text);
}

describe('CustomThemeEditor under the real Lingui runtime', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('shows no editor until a saved theme is chosen for editing, then edits that theme', async () => {
    const view = renderCloudEditorChooser();
    const chooser = await view.findByRole('button', { name: 'Edit Harbor' });

    expect(view.queryByRole('heading', { name: /^Editing / })).toBeNull();
    expect(view.queryByTestId('custom-theme-import')).toBeNull();

    await driver.click(chooser);

    expect(await view.findByRole('heading', { name: 'Editing Harbor' })).toBeVisible();
  });

  test('importing a valid pasted scheme saves all sixteen slots and its metadata to the saved theme being edited, and announces the import', async () => {
    const view = await renderEditor();

    await pasteIntoImport(view, PASTED_SCHEME);

    await vi.waitFor(() => expect(themeUpdates()).toHaveLength(1));
    const update = themeUpdates()[0];
    expect(update && new URL(update.url).pathname).toBe(`/v1/me/settings/themes/${HARBOR_ID}`);
    expect(update?.body).toHaveProperty('scheme', {
      name: 'Ayu Dark',
      author: 'A. Scheme Author',
      variant: 'dark',
      palette: {
        base00: '#0f1419',
        base01: '#131721',
        base02: '#272d38',
        base03: '#3e4b59',
        base04: '#bfbdb6',
        base05: '#e6e1cf',
        base06: '#e6e1cf',
        base07: '#f3f4f5',
        base08: '#f07178',
        base09: '#ff8f40',
        base0A: '#ffb454',
        base0B: '#b8cc52',
        base0C: '#95e6cb',
        base0D: '#59c2ff',
        base0E: '#d2a6ff',
        base0F: '#e6b673',
      },
    });
    expect(statusTexts(view)).toContain('Theme imported.');
    await vi.waitFor(() => expect(statusTexts(view)).toContain('Changes saved automatically.'));
  });

  test('an unparseable paste shows a translated inline error and writes nothing', async () => {
    const view = await renderEditor();

    await pasteIntoImport(view, 'not a scheme');

    expect(view.queryByTestId('custom-theme-import-error')?.textContent).toBe(
      'That parsed, but it isn’t a base16 theme.',
    );
    expect(themeUpdates()).toEqual([]);
  });

  test.each([
    {
      problem: 'an unresolved YAML alias',
      text: '*missing',
      message: 'That doesn’t parse as YAML or JSON.',
    },
    {
      problem: 'malformed YAML on line 1',
      text: '{[unclosed',
      message: 'That doesn’t parse as YAML or JSON — check line 1.',
    },
    {
      problem: 'two missing color slots',
      text: PASTED_SCHEME.replace('  base0E: "#d2a6ff"\n', '').replace('  base0F: "#e6b673"\n', ''),
      message: 'Missing 2 slot(s): base0E, base0F',
    },
    {
      problem: 'two invalid hex colors',
      text: PASTED_SCHEME.replace('#f07178', 'orange').replace('#e6b673', '#12'),
      message: 'Not a hex color: base08, base0F',
    },
  ])(
    'a paste with $problem shows a translated inline error and writes nothing',
    async ({ text, message }) => {
      const view = await renderEditor();

      await pasteIntoImport(view, text);

      expect(view.queryByTestId('custom-theme-import-error')?.textContent).toBe(message);
      expect(themeUpdates()).toEqual([]);
    },
  );

  test('copying as YAML writes the current theme and says "Copied" at the button', async () => {
    const write = clipboardAccepts();
    const view = await renderEditor();
    await pasteIntoImport(view, PASTED_SCHEME);

    const announced = recordStatusTexts();
    await driver.click(view.getByRole('button', { name: 'Copy as YAML' }));

    await vi.waitFor(() => expect(announced).toContain('Copied'));
    expect(pastedPalette(String(write.mock.calls[0]?.[0]))).toEqual({
      name: 'Ayu Dark',
      base00: '#0f1419',
    });
    expect(view.getByTestId('custom-theme-import')).toHaveValue('');
  });

  test('a refused copy as YAML shows the theme in a read-only box of its own, selects it, and leaves the import box empty', async () => {
    clipboardRefuses();
    const view = await renderEditor();
    await pasteIntoImport(view, PASTED_SCHEME);
    await vi.waitFor(() => expect(statusTexts(view)).toContain('Changes saved automatically.'));
    const importBox = view.getByRole<HTMLTextAreaElement>('textbox', {
      name: 'Import a base16 theme',
    });

    await driver.click(view.getByRole('button', { name: 'Copy as YAML' }));

    await vi.waitFor(() => expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    const yamlBox = view.getByRole<HTMLTextAreaElement>('textbox', { name: 'This theme as YAML' });
    expect(pastedPalette(yamlBox.value)).toEqual({ name: 'Ayu Dark', base00: '#0f1419' });
    expect(yamlBox).toHaveAttribute('readonly');
    expect(document.activeElement).toBe(yamlBox);
    expect([yamlBox.selectionStart, yamlBox.selectionEnd]).toEqual([0, yamlBox.value.length]);
    expect(importBox.value).toBe('');
    expect(
      within(view.getByRole('button', { name: 'Copy as YAML' })).getByText("Couldn't copy"),
    ).toBeVisible();

    const announced = recordStatusTexts();
    await driver.click(view.getByRole('heading', { name: 'Editing Ayu Dark' }));

    expect(document.activeElement).not.toBe(yamlBox);
    expect(announced).not.toContain('Saving changes…');
    expect(pastedPalette(yamlBox.value)).toEqual({ name: 'Ayu Dark', base00: '#0f1419' });
  });

  test('after a refused copy as YAML, editing another theme shows no YAML box', async () => {
    clipboardRefuses();
    const view = await renderEditor();
    await driver.click(view.getByRole('button', { name: 'Copy as YAML' }));
    await vi.waitFor(() => expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    expect(view.getByRole('textbox', { name: 'This theme as YAML' })).toBeVisible();

    await driver.click(view.getByRole('button', { name: 'Edit Dock' }));

    expect(await view.findByRole('heading', { name: 'Editing Dock' })).toBeVisible();
    expect(view.queryByRole('textbox', { name: 'This theme as YAML' })).toBeNull();
    expect(view.getByRole('textbox', { name: 'Import a base16 theme' })).toHaveValue('');
  });

  test('after a refused copy as YAML, editing a color removes the YAML box', async () => {
    clipboardRefuses();
    const view = await renderEditor();
    await driver.click(view.getByRole('button', { name: 'Copy as YAML' }));
    await vi.waitFor(() => expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    expect(view.getByRole('textbox', { name: 'This theme as YAML' })).toBeVisible();
    await driver.click(view.getByRole('button', { name: /^Select base0A / }));

    await driver.fill(view.getByRole('textbox', { name: 'base0A hex value' }), '#123456');

    await vi.waitFor(() =>
      expect(view.getByRole('textbox', { name: 'base0A hex value' })).toHaveValue('#123456'),
    );
    expect(view.queryByRole('textbox', { name: 'This theme as YAML' })).toBeNull();
    expect(failureLine()).toBeNull();
  });

  test('copying a color writes its hex value and says "Copied" at its button', async () => {
    const write = clipboardAccepts();
    const view = await renderEditor();
    await pasteIntoImport(view, PASTED_SCHEME);
    await driver.click(view.getByRole('button', { name: /^Select base0A / }));

    const announced = recordStatusTexts();
    await driver.click(view.getByRole('button', { name: 'Copy', exact: true }));

    await vi.waitFor(() => expect(announced).toContain('Copied'));
    expect(write).toHaveBeenCalledWith('#ffb454');
  });

  test('a refused color copy selects its hex value and says how to copy it by hand', async () => {
    clipboardRefuses();
    const view = await renderEditor();
    await pasteIntoImport(view, PASTED_SCHEME);
    await driver.click(view.getByRole('button', { name: /^Select base0A / }));
    const hex = view.getByRole<HTMLInputElement>('textbox', { name: 'base0A hex value' });

    await driver.click(view.getByRole('button', { name: 'Copy', exact: true }));

    await vi.waitFor(() => expect(failureLine()).toMatchTextContent(MANUAL_COPY_INSTRUCTION));
    expect(document.activeElement).toBe(hex);
    expect(hex.value).toBe('#ffb454');
    expect([hex.selectionStart, hex.selectionEnd]).toEqual([0, hex.value.length]);
  });
});
