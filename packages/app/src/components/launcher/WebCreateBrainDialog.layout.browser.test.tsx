import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { installShellClients } from '@/cloud-web/shell-data';
import type { CatalogWorkspace } from '@/lib/cloud-brain-catalog';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { WebCreateBrainDialog } from './WebCreateBrainDialog';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  installShellClients();
  await page.viewport(1280, 800);
});

afterEach(cleanup);

const acme: CatalogWorkspace = {
  workspaceId: 'acme',
  name: 'Acme',
  alias: 'acme',
  kind: 'team',
  canCreateBrains: true,
  atBrainLimit: false,
  canInviteMembers: true,
  canManageMembers: true,
  canManageBilling: true,
  canDelete: true,
  plan: { id: PLAN_IDS.teamsPro, name: 'Teams Pro', trial: null },
  billing: null,
  lastOpenedAt: null,
};

function heldAliasPreviews() {
  const pending: { readonly name: string; readonly answer: () => void }[] = [];
  const api = {
    workspaces: {
      brainAliases: {
        preview: ({ name }: { readonly name: string }) =>
          new Promise<{ alias: string }>((resolve) => {
            pending.push({
              name,
              answer: () => resolve({ alias: name.toLowerCase().replaceAll(' ', '-') }),
            });
          }),
      },
    },
  } as unknown as PublicApiClient;
  const checking = async (name: string) => {
    await waitFor(() => expect(pending.map((call) => call.name)).toContain(name));
  };
  const answer = (name: string) => {
    for (const call of pending.filter((held) => held.name === name)) call.answer();
  };
  return { api, checking, answer };
}

test('keeps the dialog the same height before a name, while its URL is checked, and once the URL is shown, keeping the end of a long URL in view', async () => {
  const previews = heldAliasPreviews();
  renderWithI18n(
    <WebCreateBrainDialog
      open
      onOpenChange={() => {}}
      api={previews.api}
      workspaces={[acme]}
      onCreated={() => {}}
      onSignedOut={() => {}}
      finalFocus={{ current: null }}
    />,
  );
  const dialog = await screen.findByTestId('web-create-project-dialog');
  const name = within(dialog).getByRole('textbox', { name: 'Brain name' });
  const urlLine = () => within(dialog).getByTestId('web-create-url');
  const heights: Record<string, number> = { empty: dialog.offsetHeight };

  await userEvent.fill(name, 'Roadmap');
  await previews.checking('Roadmap');
  heights.checking = dialog.offsetHeight;

  previews.answer('Roadmap');
  await waitFor(() => expect(urlLine().textContent).toContain('/acme/roadmap'));
  heights.shown = dialog.offsetHeight;

  const longName = 'Engineering onboarding guide for every new hire in the platform team';
  await userEvent.fill(name, longName);
  await previews.checking(longName);
  heights.longChecking = dialog.offsetHeight;

  previews.answer(longName);
  await waitFor(() =>
    expect(urlLine().textContent).toContain('/acme/engineering-onboarding-guide-for-every'),
  );
  heights.longShown = dialog.offsetHeight;
  const address = urlLine().querySelector('span[dir="rtl"] > bdi');
  if (address === null) throw new Error('the URL line shows no address');
  const visible = address.parentElement?.getBoundingClientRect();
  const text = document.createRange();
  text.selectNodeContents(address);
  const letters = text.getClientRects();
  expect(visible?.width).toBeLessThan(text.getBoundingClientRect().width);
  expect(letters[letters.length - 1].right).toBeLessThanOrEqual(visible?.right ?? 0);

  await userEvent.fill(name, 'a'.repeat(121));
  await within(dialog).findByTestId('web-create-name-error');
  heights.nameTooLong = dialog.offsetHeight;

  expect(heights).toEqual({
    empty: heights.empty,
    checking: heights.empty,
    shown: heights.empty,
    longChecking: heights.empty,
    longShown: heights.empty,
    nameTooLong: heights.empty,
  });
});
