import { expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

const sessionsHostCode = vi.hoisted(() => {
  const { promise, resolve } = Promise.withResolvers<void>();
  return { loaded: promise, release: () => resolve() };
});

vi.mock('./SessionsHost', async (importOriginal) => {
  await sessionsHostCode.loaded;
  return importOriginal();
});

test('opening Agents by keyboard after a resize round trip focuses the panel once its code loads', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  onTestFinished(sessionsHostCode.release);
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  await openPaneWindow();
  await openPaneDocument();
  const agents = paneButton('Agents');
  await agents.click();
  await expect.element(paneUnit('agents')).toBeVisible();
  await page.viewport(744, 900);
  await paneButton('Editor').click();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  await page.viewport(900, 900);
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await page.viewport(744, 900);
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');

  const button = agents.element();
  button.focus();
  await expect.element(agents).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('agents')).toBeVisible();
  await settleAnimations();
  expect(button).toHaveFocus();

  sessionsHostCode.release();
  await expect.poll(() => paneUnit('agents').contains(document.activeElement)).toBe(true);
});
