import { screen, within } from '@testing-library/react';
import { createLucideIcon, RefreshCw } from 'lucide-react';
import { describe, expect, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { Spinner } from './spinner';

withAppStylesheet();

async function setMotionPreference(value: 'no-preference' | 'reduce') {
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function degreesTurned(element: Element) {
  const { a, b } = new DOMMatrix(getComputedStyle(element).transform);
  return Math.round((Math.atan2(b, a) * 180) / Math.PI);
}

describe('Spinner', () => {
  test('exposes a status role with an accessible name by default', () => {
    renderWithI18n(<Spinner />);

    expect(screen.getByRole('status')).toHaveAccessibleName('Loading');
  });

  test('spins but stands still under prefers-reduced-motion', async ({ onTestFinished }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setMotionPreference('no-preference');
    renderWithI18n(<Spinner />);
    const spinner = screen.getByRole('status');
    expect(spinner.getAnimations()).toHaveLength(1);
    const firstAngle = degreesTurned(spinner);
    await expect.poll(() => degreesTurned(spinner)).not.toBe(firstAngle);

    await setMotionPreference('reduce');

    expect(spinner.getAnimations()).toHaveLength(0);
  });

  test('caller className composes with the base classes rather than replacing them', async ({
    onTestFinished,
  }) => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await setMotionPreference('no-preference');
    renderWithI18n(<Spinner className="size-[40px] text-[rgb(10,20,30)]" />);

    const spinner = screen.getByRole('status');
    expect(spinner).toHaveStyle({ width: '40px', height: '40px', color: 'rgb(10, 20, 30)' });
    expect(spinner.getAnimations()).toHaveLength(1);
  });

  test('renders the supplied icon instead of the default glyph', () => {
    const { container } = renderWithI18n(
      <>
        <Spinner aria-label="Default" />
        <Spinner aria-label="Refetching" icon={RefreshCw} />
        <RefreshCw role="img" aria-label="Refresh glyph" />
      </>,
    );
    const icons = within(container);
    const glyph = icons.getByRole('img', { name: 'Refresh glyph' });
    expect(icons.getByRole('status', { name: 'Default' }).innerHTML).not.toBe(glyph.innerHTML);
    expect(icons.getByRole('status', { name: 'Refetching' }).innerHTML).toBe(glyph.innerHTML);
  });

  test('forwards the spinner props to the supplied icon component', () => {
    const ProbeIcon = createLucideIcon('Probe', [
      ['circle', { cx: '12', cy: '12', r: '6', key: 'probe' }],
    ]);
    renderWithI18n(<Spinner icon={ProbeIcon} data-testid="probe" />);

    expect(screen.getByTestId('probe')).toBe(screen.getByRole('status', { name: 'Loading' }));
  });

  test('aria-hidden wins over the default role and label', () => {
    renderWithI18n(<Spinner aria-hidden="true" />);

    expect(screen.getByRole('status', { hidden: true })).toHaveAttribute('aria-hidden', 'true');
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('caller-supplied aria-label overrides the default', () => {
    renderWithI18n(<Spinner aria-label="Syncing project" />);

    expect(screen.getByRole('status')).toHaveAccessibleName('Syncing project');
  });
});
