import { expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('a higher-priority failure takes the ready toast’s place and closing it brings the ready toast back', async () => {
  const opened = await openCornerWindow();
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const toasts = tray.getByRole('dialog');
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  const ready = toasts.filter({ hasText: 'Version 9.9.9 ready to install' });
  await expect.element(ready).toBeVisible();
  opened.bridge.updateEvents.relaunchFailed({
    version: '9.9.9',
    downloadUrl: 'https://example.test/download',
  });
  const failed = toasts.filter({ hasText: "Update to 9.9.9 didn't install." });
  await expect.element(failed).toBeVisible();
  await expect.element(ready).not.toBeInTheDocument();
  const failedCard = failed.element();
  onTestFinished(() => dynamicActivate('en'));
  await dynamicActivate('es');
  const spanish = page.getByRole('region', { name: 'Notificaciones' });
  const translated = spanish.getByRole('dialog', {
    name: 'No se instaló la actualización a la versión 9.9.9.',
  });
  await expect.element(translated).toBeVisible();
  expect(translated.element()).toBe(failedCard);
  await expect.element(translated.getByRole('button', { name: 'Reintentar' })).toBeVisible();
  await expect
    .element(translated.getByRole('link', { name: 'Descargar manualmente' }))
    .toBeVisible();
  await translated.getByRole('button', { name: 'Cerrar notificación' }).click();
  await expect.element(translated).not.toBeInTheDocument();
  const restored = spanish.getByRole('dialog', {
    name: 'La versión 9.9.9 está lista para instalarse',
  });
  await expect.element(restored).toBeVisible();
  expect(opened.bridge.requests.dismissDownloaded).toEqual([]);
  await restored.getByRole('button', { name: 'Reiniciar' }).click();
  expect(opened.bridge.requests.relaunchNow).toBe(1);
});
