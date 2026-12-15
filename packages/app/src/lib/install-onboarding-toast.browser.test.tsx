import type { OkOnboardingToastPayload } from '@inkeep/openknowledge-core/desktop-bridge';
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

const startupCases = [
  {
    name: 'a PATH install alone is a sticky success toast carrying the summary',
    payload: {
      kind: 'startup-reclaim',
      path: { status: 'installed', summary: 'Added ok to your PATH' },
    },
    title: 'Added ok to your PATH',
    type: 'success',
    duration: 24 * 60 * 60 * 1000,
  },
  {
    name: 'a failed PATH install is an error toast',
    payload: {
      kind: 'startup-reclaim',
      path: { status: 'failed', summary: 'rc file is read-only' },
    },
    title: 'PATH install failed: rc file is read-only',
    type: 'error',
    duration: 24 * 60 * 60 * 1000,
  },
  {
    name: 'a partial PATH install is a sticky error toast carrying its own message, unprefixed',
    payload: {
      kind: 'startup-reclaim',
      path: {
        status: 'partial',
        summary:
          "Couldn't update ~/.zshrc. Check its permissions. No shell file has the managed block yet. Fix the file's permissions, then Add again.",
      },
    },
    title:
      "Couldn't update ~/.zshrc. Check its permissions. No shell file has the managed block yet. Fix the file's permissions, then Add again.",
    type: 'error',
    duration: 24 * 60 * 60 * 1000,
  },
  {
    name: 'ancestor-promote names the project that was opened instead',
    payload: { kind: 'ancestor-promote', ancestorPath: '/srv/notes' },
    title: 'Opened existing OpenKnowledge brain at /srv/notes',
    type: 'success',
    duration: 4000,
  },
] satisfies readonly {
  name: string;
  payload: OkOnboardingToastPayload;
  title: string;
  type: string;
  duration: number;
}[];

test.for(startupCases)('$name', async ({ payload, title, type, duration }, { onTestFinished }) => {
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
  bridge.sendOnboardingToast(payload);
  await act(async () => renderWithI18n(<BaseToaster />));
  expect(shownNotices()).toEqual([{ title, type, description: null }]);
  const tray = page.getByRole('region', { name: 'Notifications' });
  await expectToastExpiresIn(tray.getByRole('dialog', { name: title }), duration);
});
