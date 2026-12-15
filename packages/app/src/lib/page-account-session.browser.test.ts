import { afterEach, expect, test, vi } from 'vitest';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { answerPageFetchFromTestRealm, openPage } from '@/test-utils/page-realm.test-helper';

const KIM = {
  ...SETTINGS_API_ACCOUNT,
  userId: 'user_settings_other_000000000000000',
  name: 'Kim',
  email: 'kim@example.com',
};

let installed: SettingsApiFake | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

async function openShellPage() {
  const page = await openPage('/');
  const api = installSettingsApi();
  installed = api;
  answerPageFetchFromTestRealm(page);
  vi.spyOn(page.window.console, 'warn').mockImplementation(() => undefined);
  const session = await page.load<typeof import('./brain-session-ended')>(
    '/src/lib/brain-session-ended.ts',
  );
  const pageAccount = await page.load<typeof import('./page-account')>('/src/lib/page-account.ts');
  const { switchBrainScope } =
    await page.load<typeof import('./brain-scope')>('/src/lib/brain-scope.ts');
  const shellData = await page.load<typeof import('@/cloud-web/shell-data')>(
    '/src/cloud-web/shell-data.ts',
  );
  shellData.installShellClients();
  const endedSeenBySubscribers: boolean[] = [];
  session.subscribeAccountSession(() =>
    endedSeenBySubscribers.push(session.hasAccountSessionEnded()),
  );
  const collaborationSeenBySubscribers: boolean[] = [];
  session.subscribeBrainSession(() =>
    collaborationSeenBySubscribers.push(session.brainSessionCollaborationAllowed()),
  );
  const restores = vi.fn();
  session.registerBrainSessionRestore(restores);
  const signIn = () => shellData.readSignedInAccount();
  return {
    api,
    session,
    pageAccount,
    switchBrainScope: switchBrainScope,
    shellData,
    signIn,
    endedSeenBySubscribers,
    collaborationSeenBySubscribers,
    restores,
  };
}

test('once the account session ends, the same account answering again keeps the page read-only until sign-in', async () => {
  const page = await openShellPage();
  const account = await page.signIn();
  expect(page.pageAccount.pageAccountId()).toBe(account.userId);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(true);

  page.shellData.endShellAccountSession();

  expect(page.session.hasAccountSessionEnded()).toBe(true);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(false);
  expect(page.endedSeenBySubscribers.at(-1)).toBe(true);
  expect(page.collaborationSeenBySubscribers).toEqual([false]);

  expect(await page.shellData.recheckShellAccountSession()).toBe('alive');
  await page.signIn();
  page.shellData.endShellAccountSession();
  page.session.noteAccountSessionEnded();

  expect(page.session.hasAccountSessionEnded()).toBe(true);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(false);
  expect(page.pageAccount.pageAccountId()).toBe(account.userId);
  expect(page.pageAccount.pageAccountChangeNoted()).toBe(false);
  expect(page.endedSeenBySubscribers.at(-1)).toBe(true);
  expect(page.collaborationSeenBySubscribers).toEqual([false]);
});

test('a cancelled sign-out restores the brain, unless the account session has ended', async () => {
  const page = await openShellPage();
  await page.signIn();

  expect(page.session.beginBrainSessionSignOut()).toBe(true);
  expect(page.session.brainSessionSigningOut()).toBe(true);
  expect(page.session.beginBrainSessionSignOut()).toBe(false);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(false);
  page.session.cancelBrainSessionSignOut();

  expect(page.session.brainSessionSigningOut()).toBe(false);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(true);
  expect(page.restores).toHaveBeenCalledOnce();

  page.restores.mockClear();
  expect(page.session.beginBrainSessionSignOut()).toBe(true);
  page.session.noteAccountSessionEnded();
  page.session.cancelBrainSessionSignOut();
  page.session.reportBrainSessionRestored();

  expect(page.session.brainSessionSigningOut()).toBe(false);
  expect(page.session.hasAccountSessionEnded()).toBe(true);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(false);
  expect(page.restores).not.toHaveBeenCalled();
});

test('the account session ending clears an account change noted before it, but keeps one noted after it', async () => {
  const page = await openShellPage();
  const account = await page.signIn();
  page.api.account = KIM;

  expect(await page.shellData.recheckShellAccountSession()).toBe('unknown');

  expect(page.pageAccount.pageAccountChangeNoted()).toBe(true);
  expect(page.session.brainAccountChangePending()).toBe(true);
  expect(page.pageAccount.pageAccountId()).toBe(account.userId);

  page.session.noteAccountSessionEnded();

  expect(page.pageAccount.pageAccountChangeNoted()).toBe(false);
  expect(page.session.hasAccountSessionEnded()).toBe(true);

  expect(await page.shellData.recheckShellAccountSession()).toBe('unknown');
  page.session.noteAccountSessionEnded();

  expect(page.pageAccount.pageAccountChangeNoted()).toBe(true);
  expect(page.pageAccount.pageAccountId()).toBe(account.userId);
  page.switchBrainScope({ brainPath: '/acme/docs' });
  expect(page.session.brainAccountChangePending()).toBe(true);
  expect(page.session.brainSessionCollaborationAllowed()).toBe(false);
});

test('an account change noted before any account binds lets the first account that answers bind the page', async () => {
  const page = await openShellPage();
  page.session.reportPageAccountChanged('account-request');

  expect(page.pageAccount.pageAccountChangeNoted()).toBe(true);
  expect(page.pageAccount.pageAccountId()).toBeNull();

  const account = await page.signIn();

  expect(page.pageAccount.pageAccountId()).toBe(account.userId);
  expect(page.pageAccount.pageAccountChangeNoted()).toBe(true);
  expect(page.pageAccount.bindPageAccount(KIM.userId)).toBe(false);
  expect(page.pageAccount.bindPageAccount(account.userId)).toBe(true);
});

test('a second 401 from the account API after the session ended keeps it ended and keeps the account the page was bound to', async () => {
  const page = await openShellPage();
  const account = await page.signIn();
  page.api.account = null;

  await expect(page.shellData.shellAccountApi(account.userId).me.get()).rejects.toThrow();

  expect(page.session.hasAccountSessionEnded()).toBe(true);
  expect(page.collaborationSeenBySubscribers).toEqual([false]);

  await expect(page.shellData.shellAccountApi(account.userId).me.get()).rejects.toThrow();

  expect(page.session.hasAccountSessionEnded()).toBe(true);
  expect(page.collaborationSeenBySubscribers).toEqual([false]);
  expect(page.pageAccount.pageAccountId()).toBe(account.userId);
  expect(page.pageAccount.bindPageAccount(KIM.userId)).toBe(false);
  expect(page.endedSeenBySubscribers.at(-1)).toBe(true);
});
