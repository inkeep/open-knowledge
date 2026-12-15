import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cornerCardCount } from '@/components/proactive-cards.test-helper';
import { FEEDBACK_CARD_DELAY_MS, PROACTIVE_CARDS_STORAGE_NAME } from '@/lib/proactive-cards-store';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'member' as const };
const EMPTY_HANDBOOK = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
  role: 'viewer' as const,
  storedBytes: { text: 0, files: 0 },
};

afterEach(cleanupCloudWeb);

test('a corner card the checklist hid does not appear when the checklist is dismissed', async () => {
  await page.viewport(1440, 900);
  localStorage.setItem(
    PROACTIVE_CARDS_STORAGE_NAME,
    JSON.stringify({ doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS } }),
  );
  renderCloudWebAt('/acme', { workspaces: [ACME], brains: [EMPTY_HANDBOOK] });
  const checklist = page.getByRole('region', { name: 'Get set up' });
  await expect.element(checklist).toBeVisible();

  await checklist.getByRole('button', { name: 'Dismiss' }).click();

  await expect.element(checklist).not.toBeInTheDocument();
  await expect.element(page.getByRole('link', { name: 'Settings' })).toBeVisible();
  expect(cornerCardCount()).toBe(0);
});
