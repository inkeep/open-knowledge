import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { SettingsApiOptions } from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import { INVITATION_TO_NORTHWIND } from './workspace-join.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const CORP = {
  id: 'ws_corp',
  name: 'Corp',
  alias: 'corp',
  domain: 'example.com',
};

function dotOn(element: HTMLElement): HTMLElement | null {
  return element.querySelector<HTMLElement>('[data-slot="avatar-badge"]');
}

async function openAcme(options: SettingsApiOptions) {
  const { shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [], ...options });
  await shownAt('/acme');
}

async function joinRowOf(trigger: HTMLElement) {
  await userEvent.click(trigger);
  const switcher = await screen.findByRole('menu', { name: 'Switch workspace' });
  return await within(switcher).findByRole('menuitem', {
    name: /^(Join or create|Create) workspace/,
  });
}

test.each([
  { how: 'by company domain', open: { companyWorkspaces: [CORP] } },
  { how: 'by invitation', open: { invitationsForYou: [INVITATION_TO_NORTHWIND] } },
])(
  'a workspace open to join $how puts a dot on the closed switcher and on its Join row, with nothing unread',
  async ({ open }) => {
    await openAcme(open);

    const trigger = await screen.findByRole('button', {
      name: 'Workspace: Acme. Workspaces are available to join. Switch workspace',
    });
    expect(dotOn(trigger)).not.toBeNull();

    const join = await joinRowOf(trigger);
    await waitFor(() => expect(join).toHaveAccessibleName('Join or create workspace 1 available'));
    expect(dotOn(join)).not.toBeNull();
  },
);

test('with nothing to join and nothing unread, neither the switcher nor its Create row shows a dot', async () => {
  await openAcme({});

  const trigger = await screen.findByRole('button', { name: 'Workspace: Acme. Switch workspace' });
  const create = await joinRowOf(trigger);
  await waitFor(() => expect(create).toHaveAccessibleName('Create workspace'));

  expect(dotOn(create)).toBeNull();
  expect(trigger).toHaveAccessibleName('Workspace: Acme. Switch workspace');
  expect(dotOn(trigger)).toBeNull();
});
