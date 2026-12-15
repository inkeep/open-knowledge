import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('a held relaunch turns the ready toast into progress and a rejected relaunch offers recovery', async () => {
  const attempt = Promise.withResolvers<OkUpdateRelaunchResult>();
  let reply = attempt;
  const opened = await openCornerWindow({ answers: { relaunchNow: () => reply.promise } });
  const stack = page.getByRole('region', { name: 'Notifications', exact: true });
  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  const ready = stack.getByText('Version 9.9.9 ready to install', { exact: true });
  await expect.element(ready).toBeVisible();
  await stack.getByRole('button', { name: 'Relaunch', exact: true }).click();
  const pending = stack.getByText('Relaunching to install the update…', { exact: true });
  await expect.element(pending).toBeVisible();
  const pendingCard = stack
    .getByRole('dialog')
    .filter({ hasText: 'Relaunching to install the update…' });
  expect(pendingCard.getByRole('button').elements()).toEqual(
    pendingCard.getByRole('button', { name: 'Copy message', exact: true }).elements(),
  );
  expect(opened.bridge.requests.relaunchNow).toBe(1);
  attempt.reject(new Error('disk full'));
  await expect
    .element(stack.getByText("Couldn't start the update. Try again.", { exact: true }))
    .toBeVisible();
  await expect.element(pending).not.toBeInTheDocument();
  await expect.element(stack.getByRole('button', { name: 'Try again', exact: true })).toBeVisible();
  reply = Promise.withResolvers<OkUpdateRelaunchResult>();
  await stack.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect.element(pending).toBeVisible();
  expect(opened.bridge.requests.relaunchNow).toBe(2);
  reply.resolve({ ok: true, status: 'not-pending' });
  await expect.element(pending).not.toBeInTheDocument();
});
