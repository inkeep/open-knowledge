import { afterEach, expect, test, vi } from 'vitest';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import { answerPageFetchFromTestRealm, openPage } from '@/test-utils/page-realm.test-helper';

let installed: SettingsApiFake | undefined;

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
  const fake = installed;
  installed = undefined;
  fake?.uninstall();
});

async function joinASignalledSessionRead() {
  const page = await openPage('/');
  const settings = installSettingsApi();
  installed = settings;
  answerPageFetchFromTestRealm(page);
  const { installClientFetchWrapper } = await page.load<typeof import('@/lib/client-fetch')>(
    '/src/lib/client-fetch.ts',
  );
  const { queryClient } = await page.load<typeof import('@/lib/data/query-client')>(
    '/src/lib/data/query-client.ts',
  );
  const { endAccountRoots, SIGNED_IN_SESSION_KEY } = await page.load<
    typeof import('@/lib/data/query-roots')
  >('/src/lib/data/query-roots.ts');
  const { readAgain } = await page.load<typeof import('@/lib/data/read-again')>(
    '/src/lib/data/read-again.ts',
  );
  const shell = await page.load<typeof import('./shell-data')>('/src/cloud-web/shell-data.ts');
  shell.installShellClients();
  installClientFetchWrapper();
  queryClient.getQueryCache().build(queryClient, shell.signedInSessionQueryOptions());
  queryClient.setQueryData(SIGNED_IN_SESSION_KEY, { status: 'signed-out' });

  const signal = () =>
    readAgain(queryClient, { queryKey: SIGNED_IN_SESSION_KEY, refetchType: 'all' });
  const signalledRead = settings.hold('me.get', { phase: 'request' });
  const firstSignal = signal();
  await signalledRead.reached;
  const joined = shell.readShellQuery({ ...shell.signedInSessionQueryOptions(), retry: false });
  const endAccount = () => endAccountRoots(queryClient);
  return { shell, signal, endAccount, firstSignal, joined };
}

test('a read that joined a signalled session read answers with who the next signal finds signed in', async () => {
  const { signal, firstSignal, joined } = await joinASignalledSessionRead();

  const secondSignal = signal();

  await expect(joined).resolves.toEqual({
    status: 'signed-in',
    account: expect.objectContaining({ accountId: SETTINGS_API_ACCOUNT.userId }),
  });
  await Promise.all([firstSignal, secondSignal]);
});

test('a read that joined a session read the page cancels as it leaves its account still fails', async () => {
  const { shell, firstSignal, joined } = await joinASignalledSessionRead();

  shell.holdShellForAccountExit();

  await expect(joined).rejects.toThrow('CancelledError');
  await firstSignal;
});

test('a read that joined a session read fails, rather than reading again, when a sign-out clears the session', async () => {
  const { endAccount, firstSignal, joined } = await joinASignalledSessionRead();

  endAccount();

  await expect(joined).rejects.toThrow('CancelledError');
  await firstSignal;
});

test('a read that joined an account read fails, rather than answering with the signed-out account, when the account signs out', async () => {
  const page = await openPage('/');
  const settings = installSettingsApi();
  installed = settings;
  answerPageFetchFromTestRealm(page);
  const { installClientFetchWrapper } = await page.load<typeof import('@/lib/client-fetch')>(
    '/src/lib/client-fetch.ts',
  );
  const { queryClient } = await page.load<typeof import('@/lib/data/query-client')>(
    '/src/lib/data/query-client.ts',
  );
  const { endAccountRoots } = await page.load<typeof import('@/lib/data/query-roots')>(
    '/src/lib/data/query-roots.ts',
  );
  const { readAgain } = await page.load<typeof import('@/lib/data/read-again')>(
    '/src/lib/data/read-again.ts',
  );
  const shell = await page.load<typeof import('./shell-data')>('/src/cloud-web/shell-data.ts');
  shell.installShellClients();
  installClientFetchWrapper();
  const account = shell.signedInAccountQueryOptions(SETTINGS_API_ACCOUNT.userId);
  queryClient.getQueryCache().build(queryClient, account);
  queryClient.setQueryData(account.queryKey, SETTINGS_API_ACCOUNT);
  const refetch = settings.hold('me.get', { phase: 'request' });
  const signal = readAgain(queryClient, { queryKey: account.queryKey, refetchType: 'all' });
  await refetch.reached;
  const joined = shell.readShellQuery({ ...account, retry: false });

  endAccountRoots(queryClient);

  await expect(joined).rejects.toThrow('CancelledError');
  await signal;
});
