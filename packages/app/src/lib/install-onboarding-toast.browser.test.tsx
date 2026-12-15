import { act } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNotices } from '@/components/ui/base-toast.test-helper';
import { startupWarning } from '@/lib/retired-env-vars-toast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { dynamicActivate } from './activate-locale';
import { installDesktopBridgeStandIn } from './desktop-bridge-stand-in.test-helper';
import { installOnboardingToastListener } from './install-onboarding-toast';

test('a desktop warning received before mount shows its translated rename lines once for 24 hours', async () => {
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
  if (unsubscribe) onTestFinished(unsubscribe);
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('en');
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  window.focus();
  expect(document.hasFocus()).toBe(true);
  bridge.sendOnboardingToast(startupWarning);
  bridge.sendOnboardingToast(startupWarning);
  await act(async () => {
    renderWithI18n(<BaseToaster />, { reactStrictMode: true });
  });
  const original = page.getByRole('dialog', {
    name: 'OpenKnowledge no longer reads these environment variables. Set the new names instead.',
  });
  expect(original.element()).toBeVisible();
  await act(() => dynamicActivate('es'));
  const title =
    'OpenKnowledge ya no lee estas variables de entorno. Define los nombres nuevos en su lugar.';
  expect(page.getByText(title, { exact: true }).elements()).toHaveLength(1);
  const card = page.getByRole('dialog', { name: title, exact: true });
  expect(card.elements()).toHaveLength(1);
  expect(card.element().closest('[data-slot="toast-viewport"]')).not.toBeNull();
  expect(card.element()).toHaveAccessibleDescription(
    'OK_RECLAIM_DISABLE → OPENKNOWLEDGE_RECLAIM_DISABLE OK_UPDATER_FEED_URL → OPENKNOWLEDGE_UPDATER_FEED_URL',
  );
  const first = card
    .getByText('OK_RECLAIM_DISABLE → OPENKNOWLEDGE_RECLAIM_DISABLE', { exact: true })
    .element();
  const second = card
    .getByText('OK_UPDATER_FEED_URL → OPENKNOWLEDGE_UPDATER_FEED_URL', { exact: true })
    .element();
  expect(first.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    second.getBoundingClientRect().top,
  );

  await expectToastExpiresIn(card, 24 * 60 * 60 * 1000);
});

test('ancestor-promote names the project that was opened instead', async () => {
  const title = 'Opened existing OpenKnowledge brain at /srv/notes';
  await commands.parkPointerOutsideViewport();
  await dynamicActivate('en');
  const bridge = installDesktopBridgeStandIn({ windowKind: 'main' });
  const unsubscribe = installOnboardingToastListener({ bridge: window.okDesktop });
  if (unsubscribe) onTestFinished(unsubscribe);
  window.focus();
  expect(document.hasFocus()).toBe(true);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  bridge.sendOnboardingToast({ kind: 'ancestor-promote', ancestorPath: '/srv/notes' });
  await act(async () => renderWithI18n(<BaseToaster />));
  expect(shownNotices()).toEqual([{ title, type: 'success', description: null }]);
  const tray = page.getByRole('region', { name: 'Notifications' });
  await expectToastExpiresIn(tray.getByRole('dialog', { name: title }), 4000);
});
