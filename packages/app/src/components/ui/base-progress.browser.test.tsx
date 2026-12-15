import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { emulateForcedColors } from '../../../tests/foundation/forced-colors.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import {
  fillContrast,
  rgba,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';
import { Progress, ProgressLabel } from './base-progress';

const SIDES = ['top', 'right', 'bottom', 'left'] as const;

function slot(name: string) {
  const element = document.querySelector(`[data-slot="${name}"]`);
  if (element === null) throw new Error(`No ${name} rendered`);
  return element;
}

function standsOut(element: Element, around: readonly number[]) {
  const fill = fillContrast(textMeasurement(element).background, around);
  const style = getComputedStyle(element);
  const outline =
    style.outlineStyle !== 'none' && Number.parseFloat(style.outlineWidth) >= 1
      ? fillContrast(rgba(style.outlineColor).slice(0, 3), around)
      : 1;
  const edges = SIDES.map((side) =>
    style.getPropertyValue(`border-${side}-style`) !== 'none' &&
    Number.parseFloat(style.getPropertyValue(`border-${side}-width`)) >= 1
      ? fillContrast(rgba(style.getPropertyValue(`border-${side}-color`)).slice(0, 3), around)
      : 1,
  );
  return Math.max(fill, outline, Math.min(...edges));
}

describe('the progress bar, under forced colors', () => {
  withAppStylesheet();

  for (const scheme of ['light', 'dark'] as const) {
    test(`shows its track against the page and its filled part against the track, ${scheme}`, async () => {
      await emulateForcedColors(scheme);
      renderWithI18n(
        <div className="w-72 p-4">
          <Progress value={40}>
            <ProgressLabel>Import progress</ProgressLabel>
          </Progress>
        </div>,
      );

      await vi.waitFor(() => {
        const track = slot('progress-track');
        const indicator = slot('progress-indicator');
        const page = textMeasurement(track.parentElement as Element).background;
        const filled = indicator.getBoundingClientRect();

        expect(filled.width, 'filled part width').toBeGreaterThan(0);
        expect(filled.height, 'filled part height').toBeGreaterThan(0);
        expect(standsOut(track, page), `track against page, ${scheme}`).toBeGreaterThanOrEqual(3);
        expect(
          fillContrast(textMeasurement(indicator).background, textMeasurement(track).background),
          `filled part against track, ${scheme}`,
        ).toBeGreaterThanOrEqual(3);
      });
    });
  }
});

function indicatorStyle(): CSSStyleDeclaration {
  return (slot('progress-indicator') as HTMLElement).style;
}

describe('the progress bar', () => {
  test('exposes a progressbar role', () => {
    renderWithI18n(<Progress value={42} aria-label="Downloading" />);

    expect(screen.getByRole('progressbar', { name: 'Downloading' })).toBeTruthy();
  });

  test('a determinate value reaches the accessibility tree', () => {
    renderWithI18n(<Progress value={42} aria-label="Downloading" />);

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
  });

  test('a determinate value paints the track to that percentage', () => {
    renderWithI18n(<Progress value={42} aria-label="Downloading" />);

    expect(indicatorStyle().width).toBe('42%');
  });

  test('a null value announces nothing rather than an invented number', () => {
    renderWithI18n(<Progress value={null} aria-label="Sending report" />);

    const bar = screen.getByRole('progressbar');

    expect(bar.getAttribute('aria-valuenow')).toBeNull();
    expect(bar.getAttribute('aria-valuetext')).toBeNull();
    expect(bar.hasAttribute('data-indeterminate')).toBe(true);
  });

  test("a caller's value text still describes a bar with no value", () => {
    renderWithI18n(<Progress value={null} aria-label="Sending report" aria-valuetext="Waiting" />);

    expect(screen.getByRole('progressbar').getAttribute('aria-valuetext')).toBe('Waiting');
  });

  test('an indeterminate bar still paints the requested fill', () => {
    renderWithI18n(
      <Progress value={null} indeterminateFillPercent={30} aria-label="Sending report" />,
    );

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBeNull();
    expect(indicatorStyle().width).toBe('30%');
  });

  test('indeterminate fill is ignored once a real value arrives', () => {
    renderWithI18n(<Progress value={90} indeterminateFillPercent={40} aria-label="Downloading" />);

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('90');
    expect(indicatorStyle().width).toBe('90%');
  });

  test('an indeterminate bar with no fill requested stays empty', () => {
    renderWithI18n(<Progress value={null} aria-label="Sending report" />);

    expect(indicatorStyle().width).toBe('');
  });
});

describe('the progress bar, styled by its caller', () => {
  withAppStylesheet();

  test('a caller sets the track height through its slot', async () => {
    renderWithI18n(
      <div className="w-72">
        <Progress
          value={10}
          aria-label="Downloading"
          className="[&_[data-slot=progress-track]]:h-1.5"
        />
      </div>,
    );

    await vi.waitFor(() => {
      expect(slot('progress-track').getBoundingClientRect().height).toBe(6);
    });
  });
});
