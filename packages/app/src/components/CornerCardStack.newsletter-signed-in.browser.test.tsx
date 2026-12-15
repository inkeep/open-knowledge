import { afterEach, expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { cleanupCloudWeb, renderCloudWebAt } from '@/cloud-web/cloud-web-shell.test-helper';
import { SETTINGS_API_ACCOUNT } from '@/lib/data/settings-api.test-helper';
import { cornerRegion, DAY_MS, seedProactiveCards } from './proactive-cards.test-helper';

afterEach(cleanupCloudWeb);

test('a signed-in person is offered Stay in the loop in the shell and subscribes with their account email', async () => {
  await page.viewport(1280, 800);
  seedProactiveCards({
    signedInHere: true,
    doneAt: { star: Date.now() - 30 * DAY_MS, feedback: Date.now() - 8 * DAY_MS },
  });
  const sent: unknown[] = [];
  const { fake, shownAt } = renderCloudWebAt(
    '/acme',
    {
      workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' }],
      brains: [
        {
          brainId: 'b0000019-0000-4000-8000-000000000000',
          workspaceId: 'ws_acme',
          name: 'Handbook',
          alias: 'handbook',
          role: 'viewer',
          storedBytes: { text: 12, files: 0 },
        },
      ],
    },
    (url, init) => {
      if (url.pathname !== '/api/subscribe') return undefined;
      sent.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json({ ok: true }));
    },
  );
  await shownAt('/acme');

  const card = cornerRegion().getByRole('region', { name: 'Stay in the loop', exact: true });
  await expect
    .element(card.getByRole('textbox', { name: 'Email address' }))
    .toHaveValue(SETTINGS_API_ACCOUNT.email);
  await card.getByRole('button', { name: 'Subscribe' }).click();

  await expect.element(card.getByText('Thanks for subscribing!')).toBeVisible();
  expect(sent).toEqual([{ email: SETTINGS_API_ACCOUNT.email, source: 'post_update_card' }]);
  await expect
    .poll(async () => {
      const { settings } = await fake.accountSettings();
      return settings['emails.subscribedToMarketing'].value;
    })
    .toBe(true);
});
