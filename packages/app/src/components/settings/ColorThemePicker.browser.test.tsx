import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { COLOR_THEMES, type ColorThemeSelection, defaultThemeTokens } from '@/lib/color-themes';
import { renderWithI18n as render } from '../../../tests/foundation/render-with-i18n.test-helper';

type Assignment = [slot: 'light' | 'dark', id: string];

async function renderPicker(
  selection: ColorThemeSelection,
  onAssign: (slot: 'light' | 'dark', id: string) => void = () => {},
  slotMode?: 'light' | 'dark',
) {
  const { ColorThemePicker } = await import('./ColorThemePicker');
  return render(
    <ColorThemePicker
      selection={selection}
      onAssign={onAssign}
      slotMode={slotMode}
      aria-label="Color theme"
    />,
  );
}

const DEFAULTS: ColorThemeSelection = { light: 'default', dark: 'default' };

function swatchStyles(themeLabel: RegExp): string {
  const tile = screen.getByRole('group', { name: themeLabel });
  return Array.from(
    tile.querySelectorAll<HTMLElement>('[data-theme-swatch] [style], [data-theme-swatch]'),
  )
    .map((el) => el.getAttribute('style') ?? '')
    .join(' ');
}

describe('ColorThemePicker', () => {
  afterEach(async () => {
    await dynamicActivate('en');
    cleanup();
  });

  test('exposes the slot-forwarded description and invalid state on the group', async () => {
    const { ColorThemePicker } = await import('./ColorThemePicker');
    render(
      <ColorThemePicker
        selection={DEFAULTS}
        onAssign={() => {}}
        aria-label="Color theme"
        aria-describedby="palette-description"
        aria-invalid
      />,
    );

    const group = screen.getByRole('group', { name: 'Color theme' });
    expect(group.getAttribute('aria-describedby')).toBe('palette-description');
    expect(group.getAttribute('aria-invalid')).toBe('true');
  });

  test('renders one tile per registered theme, each with a sun and a moon', async () => {
    await renderPicker(DEFAULTS);
    for (const theme of COLOR_THEMES) {
      expect(screen.getByText(theme.label)).toBeDefined();
      expect(screen.getByLabelText(`Use ${theme.label} as the light theme`)).toBeDefined();
      expect(screen.getByLabelText(`Use ${theme.label} as the dark theme`)).toBeDefined();
    }
  });

  test('exposes editing only for declared saved palettes', async () => {
    const selected: Array<string | null> = [];
    const { ColorThemePicker } = await import('./ColorThemePicker');
    const savedTheme = {
      ...(COLOR_THEMES[1] as (typeof COLOR_THEMES)[number]),
      id: 'saved-personal',
      label: 'Personal',
    };
    render(
      <ColorThemePicker
        selection={DEFAULTS}
        themes={[...COLOR_THEMES, savedTheme]}
        onAssign={() => {}}
        editControl={{
          themeIds: ['saved-personal'],
          selectedId: 'saved-personal',
          onSelect: (id) => selected.push(id),
        }}
        aria-label="Color theme"
      />,
    );

    const editPersonal = screen.getByRole('button', { name: 'Hide Personal editor' });
    expect(editPersonal.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByRole('button', { name: 'Edit Dracula' })).toBeNull();
    await userEvent.click(editPersonal);
    expect(selected).toEqual([null]);
  });

  test('presses the sun on the light palette and the moon on the dark one', async () => {
    await renderPicker({ light: 'catppuccin-latte', dark: 'dracula' });
    expect(
      screen.getByLabelText('Use Catppuccin Latte as the light theme').getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getByLabelText('Use Catppuccin Latte as the dark theme').getAttribute('aria-pressed'),
    ).toBe('false');
    expect(
      screen.getByLabelText('Use Dracula as the dark theme').getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getByLabelText('Use Dracula as the light theme').getAttribute('aria-pressed'),
    ).toBe('false');
  });

  test('one palette can hold both modes at once', async () => {
    await renderPicker({ light: 'gruvbox', dark: 'gruvbox' });
    expect(
      screen.getByLabelText('Use Gruvbox as the light theme').getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      screen.getByLabelText('Use Gruvbox as the dark theme').getAttribute('aria-pressed'),
    ).toBe('true');
  });

  test('clicking the tile body assigns only the mode on screen', async () => {
    const calls: Assignment[] = [];
    await renderPicker(
      { light: 'catppuccin-latte', dark: 'monokai' },
      (slot, id) => calls.push([slot, id]),
      'dark',
    );
    const swatch = screen
      .getByRole('group', { name: /Dracula/ })
      .querySelector('[data-theme-swatch]');
    expect(swatch).not.toBeNull();
    await userEvent.click(
      screen.getByRole('button', { name: 'Use Dracula for the active dark mode' }),
    );
    expect(calls).toEqual([['dark', 'dracula']]);
  });

  test('exposes the clickable swatch as a named keyboard control', async () => {
    await renderPicker(DEFAULTS, () => {}, 'dark');

    const swatchButton = screen.getByRole('button', {
      name: 'Use Dracula for the active dark mode',
    });
    expect(swatchButton.tabIndex).toBe(0);
    expect(swatchButton.getAttribute('aria-hidden')).toBeNull();
    expect(swatchButton.querySelector('[data-theme-swatch]')).not.toBeNull();
  });

  test('localizes the active mode inside the swatch accessible name', async () => {
    await dynamicActivate('fr');
    await renderPicker(DEFAULTS, () => {}, 'dark');

    expect(
      screen.getByRole('button', { name: 'Utiliser Dracula pour le mode sombre actif' }),
    ).toBeDefined();
    expect(screen.queryByRole('button', { name: /active dark mode/ })).toBeNull();
  });

  test('fires onAssign with the slot the pressed icon owns', async () => {
    const calls: Assignment[] = [];
    await renderPicker(DEFAULTS, (slot, id) => calls.push([slot, id]));
    await userEvent.click(screen.getByLabelText('Use Catppuccin Frappé as the dark theme'));
    await userEvent.click(screen.getByLabelText('Use Catppuccin Latte as the light theme'));
    expect(calls).toEqual([
      ['dark', 'catppuccin-frappe'],
      ['light', 'catppuccin-latte'],
    ]);
  });

  test('re-pressing the icon of an already-assigned palette does not clear the slot', async () => {
    const calls: Assignment[] = [];
    await renderPicker({ light: 'default', dark: 'dracula' }, (slot, id) => calls.push([slot, id]));
    await userEvent.click(screen.getByLabelText('Use Dracula as the dark theme'));
    expect(calls).toEqual([]);
  });

  test('paints the Default tile from literal base tokens, not cascaded CSS vars', async () => {
    await renderPicker(DEFAULTS);
    const styles = swatchStyles(/Default/);
    expect(styles).not.toContain('var(--');
    const tokens = defaultThemeTokens('light');
    expect(styles).toContain(tokens.background);
    expect(styles).toContain(tokens.primary);
    expect(styles).toContain(tokens['syntax-keyword']);
  });

  test('follows slotMode for the Default tile only', async () => {
    await renderPicker(DEFAULTS, () => {}, 'light');
    const lightDefault = swatchStyles(/Default/);
    const lightDracula = swatchStyles(/Dracula/);
    cleanup();
    await renderPicker(DEFAULTS, () => {}, 'dark');
    expect(swatchStyles(/Default/)).not.toBe(lightDefault);
    expect(swatchStyles(/Default/)).toContain(defaultThemeTokens('dark').background);
    expect(swatchStyles(/Dracula/)).toBe(lightDracula);
  });
});
