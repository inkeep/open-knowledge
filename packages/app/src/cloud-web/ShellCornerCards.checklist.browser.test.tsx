import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cornerCardCount } from '@/components/proactive-cards.test-helper';
import {
  FEEDBACK_CARD_DELAY_MS,
  PROACTIVE_CARDS_STORAGE_NAME,
  proactiveCardsSession,
} from '@/lib/proactive-cards-store';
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

test('a corner card picked before the workspace list loads hides once the checklist shows', async () => {
  await page.viewport(1440, 900);
  localStorage.setItem(
    PROACTIVE_CARDS_STORAGE_NAME,
    JSON.stringify({ doneAt: { star: Date.now() - FEEDBACK_CARD_DELAY_MS } }),
  );
  let releaseWorkspaces = () => {};
  renderCloudWebAt('/acme', { workspaces: [ACME], brains: [EMPTY_HANDBOOK] }, undefined, (fake) => {
    releaseWorkspaces = fake.hold('workspaces.list').release;
  });
  await expect.poll(() => proactiveCardsSession.card()).toBe('feedback');

  releaseWorkspaces();

  await expect.element(page.getByRole('region', { name: 'Get set up' })).toBeVisible();
  expect(cornerCardCount()).toBe(0);
});
