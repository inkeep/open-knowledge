import type { UninstallDispatchResult } from '@inkeep/openknowledge-core/uninstall-bridge';
import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';

test('the uninstall entry paints its initial screen, then the screen the bridge sends', async () => {
  const ready = Promise.withResolvers<UninstallDispatchResult>();
  let readyRequests = 0;
  window.okUninstall = {
    ready: () => {
      readyRequests += 1;
      return ready.promise;
    },
    send: () => Promise.resolve({ kind: 'accepted' }),
  };
  onTestFinished(() => {
    delete window.okUninstall;
  });
  onTestFinished(() => ready.resolve({ kind: 'refused', reason: 'unknown-window' }));

  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  onTestFinished(() => root.remove());

  const originalUrl = window.location.href;
  const url = new URL(originalUrl);
  url.searchParams.set('locale', 'en');
  window.history.replaceState(null, '', url);
  onTestFinished(() => window.history.replaceState(null, '', originalUrl));

  await import('./main');

  await expect.poll(() => readyRequests).toBeGreaterThan(0);
  await expect
    .element(page.getByRole('main').getByText('Preparing to uninstall OpenKnowledge'))
    .toBeVisible();

  ready.resolve({
    kind: 'screen',
    screen: {
      kind: 'notice',
      notice: {
        title: 'Cleanup finished',
        paragraphs: ['OpenKnowledge was removed.'],
        confirmLabel: 'Close',
      },
    },
  });

  await expect.element(page.getByRole('alertdialog', { name: 'Cleanup finished' })).toBeVisible();
  await expect
    .element(page.getByText('Preparing to uninstall OpenKnowledge'))
    .not.toBeInTheDocument();
});
