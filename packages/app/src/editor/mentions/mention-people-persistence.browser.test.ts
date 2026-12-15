import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import { bindPageAccount, resetPageAccountForTests } from '@/lib/page-account';
import {
  __resetMentionDirectoryForTests,
  getCachedMentionPeople,
  loadMentionPeople,
} from './mention-discovery';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer(location.origin));
const ENCODED_SERVER = encodeURIComponent(location.origin);
const BRAIN = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const OTHER_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';
const DAY_MS = 24 * 60 * 60 * 1000;

const sheila = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Sheila',
  email: 'sheila@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};

function named(candidates: readonly CommentMentionCandidate[]) {
  return candidates.map(({ userId, displayName }) => ({ userId, displayName, removed: false }));
}

function peopleName(accountId: string, brainId: string): string {
  return `ok@${ENCODED_SERVER}/a/${accountId}/b/${brainId}:cache-v1:mention-people:4`;
}

const originalLocation = window.location.href;

function persistedPeople(savedAt: number): string {
  return JSON.stringify({
    savedAt,
    expiresAt: savedAt + 7 * DAY_MS,
    value: { candidates: [sheila], people: named([sheila]) },
  });
}

function showCloudBrain(accountId: string, brainId = BRAIN): void {
  window.history.replaceState(null, '', `/projects/${brainId}/`);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: accountId,
    displayName: accountId,
    displayEmail: '',
    display_name: accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-16T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  resetPageAccountForTests();
  bindPageAccount(accountId);
}

function reloadPage(): void {
  __resetMentionDirectoryForTests();
  queryClient.clear();
}

beforeEach(() => {
  installClients(
    createWebClients({
      cloudServer: SERVER,
      onSignedIn: () => {},
    }),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      const { pathname } = new URL(String(url), window.location.href);
      if (!pathname.endsWith('/members')) throw new Error(`unexpected request to ${pathname}`);
      return Response.json(brainMemberPage([sheila]));
    }),
  );
  setCommentsAvailable(true);
});

afterEach(() => {
  window.history.replaceState(null, '', originalLocation);
  reloadPage();
  vi.unstubAllGlobals();
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetPageAccountForTests();
  localStorage.clear();
});

test("a Cloud brain's people are kept under that brain and its account", async () => {
  showCloudBrain('usr_1');

  expect(await loadMentionPeople()).toEqual([sheila]);

  expect(Object.keys(localStorage)).toEqual([peopleName('usr_1', BRAIN)]);
  expect(JSON.parse(localStorage.getItem(peopleName('usr_1', BRAIN)) ?? 'null')).toMatchObject({
    value: { candidates: [sheila], people: named([sheila]) },
  });
});

test('persisted people stay with their brain and their account, apart from an account whose id begins the same', async () => {
  showCloudBrain('usr_1');
  await loadMentionPeople();
  reloadPage();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  );

  showCloudBrain('usr_1', OTHER_BRAIN);
  expect(getCachedMentionPeople()).toEqual([]);
  showCloudBrain('usr_12');
  expect(getCachedMentionPeople()).toEqual([]);
  showCloudBrain('usr_1');
  expect(getCachedMentionPeople()).toEqual([sheila]);
});

test("loading people removes another account's copy of this brain and lists other brains left past the maximum age", async () => {
  const now = Date.now();
  const anotherAccountsCopy = peopleName('usr_12', BRAIN);
  const unopenedAndExpired = peopleName('usr_1', OTHER_BRAIN);
  const anotherAccountsOtherBrain = peopleName('usr_12', OTHER_BRAIN);
  localStorage.setItem(anotherAccountsCopy, persistedPeople(now));
  localStorage.setItem(unopenedAndExpired, persistedPeople(now - 30 * DAY_MS));
  localStorage.setItem(anotherAccountsOtherBrain, persistedPeople(now));
  showCloudBrain('usr_1');

  await loadMentionPeople();

  expect(Object.keys(localStorage).sort()).toEqual(
    [peopleName('usr_1', BRAIN), anotherAccountsOtherBrain].sort(),
  );
});
