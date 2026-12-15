import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { switchBrainScope } from './brain-scope';
import * as session from './brain-session-ended';
import { installClientFetchWrapper } from './client-fetch';
import { startPageSessionAfresh } from './page-session.test-helper';
import { publicApiFetch } from './public-api-client';

const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const locationBefore = `${location.pathname}${location.search}${location.hash}`;

function refusedForAnotherAccount(): Response {
  return Response.json(
    {
      defined: false,
      code: 'CONFLICT',
      message: 'This request was made for a different account.',
      data: { reason: 'principal_mismatch' },
    },
    {
      status: 409,
      headers: { 'cache-control': 'no-store', 'openknowledge-auth-error': 'principal_mismatch' },
    },
  );
}

beforeEach(() => {
  startPageSessionAfresh();
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', locationBefore);
});

async function openBrainPage() {
  const network = vi.fn(async (): Promise<Response> => Response.json({}));
  vi.stubGlobal('fetch', network);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    displayName: 'A',
    displayEmail: '',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-09-21T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  installClientFetchWrapper({
    onBrainAccountChanged: session.reportBrainAccountChanged,
    onPageAccountChanged: session.reportPageAccountChanged,
    onBrainAuthorized: session.reportBrainSessionRestored,
    getBrainSessionRevision: session.getBrainSessionRevision,
  });
  return {
    accountChanged: session.brainAccountChangePending,
    collaborationAllowed: session.brainSessionCollaborationAllowed,
    accountRequestRefused: async () => {
      network.mockResolvedValueOnce(refusedForAnotherAccount());
      await publicApiFetch('account')(`${location.origin}/v1/me/settings`, {});
    },
    projectRequestRefused: async () => {
      network.mockResolvedValueOnce(refusedForAnotherAccount());
      await window.fetch('/api/skills');
    },
    projectRequestAnswered: async () => {
      await window.fetch('/api/skills');
    },
    leaveProject: () => switchBrainScope({ brainPath: null }),
  };
}

test('an account refusal keeps the account question open through a brain answer and a brain switch', async () => {
  const page = await openBrainPage();

  await page.accountRequestRefused();
  expect(page.accountChanged()).toBe(true);

  await page.projectRequestAnswered();
  expect(page.accountChanged()).toBe(true);

  page.leaveProject();
  expect(page.accountChanged()).toBe(true);
  expect(page.collaborationAllowed()).toBe(false);
});

test('a brain answer closes the account question a brain refusal raised, but not once an account request was also refused', async () => {
  const page = await openBrainPage();

  await page.projectRequestRefused();
  expect(page.accountChanged()).toBe(true);
  await page.projectRequestAnswered();
  expect(page.accountChanged()).toBe(false);

  await page.projectRequestRefused();
  await page.accountRequestRefused();
  await page.projectRequestAnswered();
  expect(page.accountChanged()).toBe(true);
});
