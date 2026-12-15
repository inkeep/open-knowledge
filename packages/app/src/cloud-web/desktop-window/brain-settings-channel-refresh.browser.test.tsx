import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { cleanupCloudWeb, renderCloudWebAt } from '../cloud-web-shell.test-helper';

beforeEach(async () => {
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  queryClient.clear();
});

const HANDBOOK_ID = '7a3c1e2b-9d4f-4c6e-8b0a-2f1e3d4c5b6a';

test("a Cloud brain's Files and links settings show a setting changed elsewhere as soon as the brain signals its settings changed", async () => {
  const { fake, shownAt } = renderCloudWebAt('/acme/handbook/~/settings/preferences', {
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      {
        brainId: HANDBOOK_ID,
        workspaceId: 'ws_acme',
        name: 'Handbook',
        alias: 'handbook',
        role: 'editor',
      },
    ],
    brainSettings: { [HANDBOOK_ID]: { stored: { 'validation.links': 'off' } } },
  });
  onTestFinished(cleanupCloudWeb);
  await shownAt('/acme/handbook/');
  await screen.findByRole('dialog', { name: 'Files and links' });
  const brokenLinks = await screen.findByRole('combobox', { name: 'Broken internal links' });
  await expect.poll(() => brokenLinks.textContent).toBe("Don't show");
  const state = fake.brainSettings.get(HANDBOOK_ID);
  if (state === undefined) throw new Error('the fake holds no settings for the brain');

  state.stored = { 'validation.links': 'on' };
  emitDocumentsChanged(['settings']);

  await expect
    .poll(() => screen.getByRole('combobox', { name: 'Broken internal links' }).textContent)
    .toBe('Show');
});
