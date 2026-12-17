import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { InstanceBadge } from './InstanceBadge';

withAppStylesheet();

function setOkDesktop(value: { instanceLabel: string | null; appVersion?: string } | undefined) {
  vi.stubGlobal('okDesktop', value);
}

function expectAnnouncedInPlaceOfLabel(badge: HTMLElement, label: string, announced: string) {
  const announcement = within(badge).getByText(announced);
  expect(announcement.getBoundingClientRect().width).toBe(1);
  expect(getComputedStyle(announcement).position).toBe('absolute');
  expect(announcement.closest('[aria-hidden="true"]')).toBeNull();
  expect(within(badge).getByText(label).getAttribute('aria-hidden')).toBe('true');
}

function renderInstanceBadge(className?: string) {
  return renderWithI18n(
    <TooltipProvider>
      <InstanceBadge className={className} />
    </TooltipProvider>,
  );
}

describe('InstanceBadge runtime behavior', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('renders nothing without a desktop host (web / CLI distribution)', () => {
    setOkDesktop(undefined);
    renderInstanceBadge();
    expect(screen.queryByTestId('instance-badge')).toBeNull();
  });

  test('renders nothing when the host reports no instance label (default install)', () => {
    setOkDesktop({ instanceLabel: null });
    renderInstanceBadge();
    expect(screen.queryByTestId('instance-badge')).toBeNull();
  });

  test('renders the branch label for a named parallel instance', () => {
    setOkDesktop({ instanceLabel: 'theming-as-plugin' });
    renderInstanceBadge('ml-[13px]');

    const badge = screen.getByTestId('instance-badge');
    expect(badge.textContent).toContain('theming-as-plugin');
    expectAnnouncedInPlaceOfLabel(badge, 'theming-as-plugin', 'App instance: theming-as-plugin');
    expect(badge.getAttribute('data-variant')).toBe('secondary');
    expect(getComputedStyle(badge).marginLeft).toBe('13px');
  });

  test('is a static label, not something that looks clickable', () => {
    setOkDesktop({ instanceLabel: 'Cloud', appVersion: '0.81.5' });
    renderInstanceBadge();

    const badge = screen.getByTestId('instance-badge');
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    expect(badge.querySelector('svg')).toBeNull();
    expect(getComputedStyle(badge).cursor).toBe('default');
  });

  test('its tooltip names the build and its version', async () => {
    setOkDesktop({ instanceLabel: 'Cloud', appVersion: '0.81.5' });
    renderInstanceBadge();

    await userEvent.hover(screen.getByTestId('instance-badge'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Cloud build, v0.81.5.');
    expect(tooltip.textContent).toContain('kept separate from other OpenKnowledge apps');
  });

  test('announces the build and its version to assistive tech', () => {
    setOkDesktop({ instanceLabel: 'Cloud', appVersion: '0.81.5' });
    renderInstanceBadge();

    expectAnnouncedInPlaceOfLabel(
      screen.getByTestId('instance-badge'),
      'Cloud',
      'App instance: Cloud, v0.81.5',
    );
  });

  test('a keyboard user reaches the build and its version without hovering', async () => {
    setOkDesktop({ instanceLabel: 'Cloud', appVersion: '0.81.5' });
    renderInstanceBadge();

    await userEvent.tab();
    await expect.element(page.getByTestId('instance-badge')).toHaveFocus();
    expect(await screen.findByRole('tooltip', { name: /^Cloud build, v0\.81\.5\./ })).toBeTruthy();
  });

  test('treats the 0.0.0 placeholder version as unknown', async () => {
    setOkDesktop({ instanceLabel: 'Cloud', appVersion: '0.0.0' });
    renderInstanceBadge();

    const badge = screen.getByTestId('instance-badge');
    expectAnnouncedInPlaceOfLabel(badge, 'Cloud', 'App instance: Cloud');
    await userEvent.hover(badge);
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Cloud build.');
    expect(tooltip.textContent).not.toContain('0.0.0');
  });

  test('its tooltip leaves the version out when the host does not report one', async () => {
    setOkDesktop({ instanceLabel: 'Cloud' });
    renderInstanceBadge();

    await userEvent.hover(screen.getByTestId('instance-badge'));
    const tooltip = await screen.findByRole('tooltip');
    expect(tooltip.textContent).toContain('Cloud build.');
    expect(tooltip.textContent).not.toContain('undefined');
  });
});
