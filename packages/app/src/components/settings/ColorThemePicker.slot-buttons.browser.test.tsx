import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { COLOR_THEMES } from '@/lib/color-themes';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ColorThemePicker } from './ColorThemePicker';

afterEach(cleanup);

function shown(element: HTMLElement): boolean {
  return element.checkVisibility({ opacityProperty: true });
}

function renderPicker() {
  const [lightPalette, darkPalette, other] = COLOR_THEMES;
  if (lightPalette === undefined || darkPalette === undefined || other === undefined)
    throw new Error('Three built-in palettes are needed');
  renderWithI18n(
    <>
      <p>Outside the palettes</p>
      <ColorThemePicker
        aria-label="Color theme"
        selection={{ light: lightPalette.id, dark: darkPalette.id }}
        themes={[lightPalette, darkPalette, other]}
        onAssign={vi.fn()}
      />
    </>,
  );
  const slotButton = (label: string, mode: 'light' | 'dark') =>
    screen.getByRole('button', { name: `Use ${label} as the ${mode} theme` });
  return { lightPalette, darkPalette, other, slotButton };
}

test('a palette keeps the button of the mode it is assigned to in view and hides its other one', async () => {
  const { lightPalette, darkPalette, slotButton } = renderPicker();
  await userEvent.hover(screen.getByText('Outside the palettes'));

  await vi.waitFor(() =>
    expect([
      shown(slotButton(lightPalette.label, 'light')),
      shown(slotButton(lightPalette.label, 'dark')),
      shown(slotButton(darkPalette.label, 'dark')),
      shown(slotButton(darkPalette.label, 'light')),
    ]).toEqual([true, false, true, false]),
  );
});

test("another palette's sun and moon buttons show only while it is pointed at or focused", async () => {
  const { other, slotButton } = renderPicker();
  const light = slotButton(other.label, 'light');
  const dark = slotButton(other.label, 'dark');
  await userEvent.hover(screen.getByText('Outside the palettes'));
  await vi.waitFor(() => expect([shown(light), shown(dark)]).toEqual([false, false]));

  await userEvent.hover(screen.getByRole('group', { name: other.label }));
  await vi.waitFor(() => expect([shown(light), shown(dark)]).toEqual([true, true]));

  await userEvent.hover(screen.getByText('Outside the palettes'));
  await vi.waitFor(() => expect([shown(light), shown(dark)]).toEqual([false, false]));

  screen.getByRole('button', { name: `Use ${other.label} for the active light mode` }).focus();
  await vi.waitFor(() => expect([shown(light), shown(dark)]).toEqual([true, true]));
});
