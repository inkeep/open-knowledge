import { ACCOUNT_BASES_REMOVED_AT_SIGN_OUT } from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import {
  type CloudServer,
  parseCloudBrainId,
  type ScopedStorageScope,
  storageName,
} from '@inkeep/openknowledge-core/names';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { forgetCachedCommentThreadLists } from '@/comments/comment-thread-list-cache';
import { TEST_CLOUD_BRAIN_ID } from '@/editor/stored-names.test-helper';
import { baseWithTail } from './browser-storage/scoped-names';
import { clients } from './data/clients/installed-clients';
import { startPageSessionAfresh } from './page-session.test-helper';

let cloudWebMark: HTMLMetaElement | undefined;
let kept: string[] = [];
let commentListsRemoval = '';

function storedNames(): string[] {
  return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index) ?? '');
}

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('the fixture value was refused');
  return value;
}

const CACHE = ACCOUNT_BASES_REMOVED_AT_SIGN_OUT.cache;
const COMMENT_LISTS_REMOVAL = 'comment-thread-lists-removal-v1';
const BRAIN_ID = issued(parseCloudBrainId(TEST_CLOUD_BRAIN_ID));

async function openCloudBrainSignedInAs(accountId: string): Promise<CloudServer> {
  cloudWebMark = document.createElement('meta');
  cloudWebMark.name = LAUNCHER_SHELL_META_NAME;
  cloudWebMark.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(cloudWebMark);
  const { installShellClients, recheckShellAccountSession } = await import(
    '@/cloud-web/shell-data'
  );
  const { keepPageWhenAccountSessionEnds } = await import('./brain-session-ended');
  installShellClients();
  keepPageWhenAccountSessionEnds(recheckShellAccountSession);
  const { bindPageAccount } = await import('./page-account');
  const { enterBrain } = await import('./brain-scope');
  const { setBrowserBrainId } = await import('./brain-capabilities');
  const server = clients().cloudServer;
  expect(bindPageAccount(accountId)).toBe(true);
  setBrowserBrainId(TEST_CLOUD_BRAIN_ID);
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId },
      workspaceId: 'wsp_9z8y',
      brainId: BRAIN_ID,
    },
    name: 'Handbook',
  });
  return server;
}

function brainOf(server: CloudServer, accountId: string): ScopedStorageScope {
  return {
    per: 'brain',
    brain: { host: 'cloud', account: { server, accountId }, brainId: BRAIN_ID },
  };
}

function seed(base: string, scope: ScopedStorageScope): string {
  const name = issued(storageName(base, scope));
  localStorage.setItem(name, '{"savedAt":1,"expiresAt":2,"value":[]}');
  return name;
}

function seedCaches(server: CloudServer): void {
  const peopleList = baseWithTail(CACHE, ['mention-people', '3']);
  seed(peopleList, brainOf(server, 'usr_ada'));
  seed(baseWithTail(CACHE, ['workspaces', '1']), {
    per: 'account',
    account: { server, accountId: 'usr_ada' },
  });
  kept = [seed(peopleList, brainOf(server, 'usr_ada2'))];
  commentListsRemoval = issued(
    storageName(COMMENT_LISTS_REMOVAL, {
      per: 'account',
      account: { server, accountId: 'usr_ada' },
    }),
  );
  expect(storedNames()).toHaveLength(3);
}

beforeEach(async () => {
  startPageSessionAfresh();
  localStorage.clear();
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ status: 401 }, { status: 401 })),
  );
  window.history.replaceState(null, '', `/brains/${TEST_CLOUD_BRAIN_ID}/`);
  seedCaches(await openCloudBrainSignedInAs('usr_ada'));
});

afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
  cloudWebMark?.remove();
  cloudWebMark = undefined;
  window.history.replaceState(null, '', '/');
});

test("an expired session removes the signed-out account's cached lists and keeps another account's", async () => {
  const { reportBrainSessionEnded } = await import('./brain-session-ended');
  reportBrainSessionEnded(`/brains/${TEST_CLOUD_BRAIN_ID}`);
  expect(new Set(storedNames())).toEqual(new Set([...kept, commentListsRemoval]));
  await forgetCachedCommentThreadLists({ server: clients().cloudServer, accountId: 'usr_ada' });
  expect(new Set(storedNames())).toEqual(new Set(kept));
});

test('another account signing in removes cached people lists', async () => {
  const { reportBrainAccountChanged } = await import('./brain-session-ended');
  reportBrainAccountChanged();
  expect(storedNames()).toEqual([...kept, commentListsRemoval]);
  await forgetCachedCommentThreadLists({ server: clients().cloudServer, accountId: 'usr_ada' });
  expect(storedNames()).toEqual(kept);
});
