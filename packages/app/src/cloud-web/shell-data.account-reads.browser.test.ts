import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { QueryKey } from '@tanstack/react-query';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import {
  installNotificationsApi,
  unreadNotifications,
} from '@/notifications/notifications-api.test-helper';
import type { OpenedPage } from '@/test-utils/page-realm.test-helper';
import { answerPageFetchFromTestRealm, openPage } from '@/test-utils/page-realm.test-helper';
import { shellBrainPath } from './shell-paths';

const SAM_WORKSPACE = { workspaceId: 'ws_sam_team', name: "Sam's team", alias: 'sams-team' };
const SAM_BRAIN = {
  brainId: '7b1e2c34-5d6f-4a8b-9c0d-1e2f3a4b5c6d',
  workspaceId: SAM_WORKSPACE.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
};
const KIM = {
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

async function loadShellModules(page: OpenedPage) {
  const { installClientFetchWrapper } = await page.load<typeof import('@/lib/client-fetch')>(
    '/src/lib/client-fetch.ts',
  );
  const { queryClient } = await page.load<typeof import('@/lib/data/query-client')>(
    '/src/lib/data/query-client.ts',
  );
  const session = await page.load<typeof import('@/lib/brain-session-ended')>(
    '/src/lib/brain-session-ended.ts',
  );
  const { switchBrainScope } =
    await page.load<typeof import('@/lib/brain-scope')>('/src/lib/brain-scope.ts');
  const shellData = await page.load<typeof import('./shell-data')>('/src/cloud-web/shell-data.ts');
  shellData.installShellClients();
  return {
    installClientFetchWrapper,
    queryClient,
    session,
    switchBrainScope,
    shellData,
  };
}

async function openShell() {
  const page = await openPage('/');
  const notifications = installNotificationsApi();
  notifications.items = unreadNotifications(3, { workspaceId: SAM_WORKSPACE.workspaceId });
  const settings = installSettingsApi({ workspaces: [SAM_WORKSPACE], brains: [SAM_BRAIN] });
  installed = settings;
  const network = vi.mocked(globalThis.fetch);
  answerPageFetchFromTestRealm(page);
  const { installClientFetchWrapper, queryClient, session, shellData } =
    await loadShellModules(page);
  const { readShellQuery, readSignedInAccount, shellQueries } = shellData;
  installClientFetchWrapper({
    onPageAccountChanged: session.reportPageAccountChanged,
    getBrainSessionRevision: session.getBrainSessionRevision,
  });
  const account = await readSignedInAccount();
  return {
    accountId: account.userId,
    queries: shellQueries(account.userId),
    queryClient,
    readShellQuery,
    settings,
    notifications,
    accountChanged: session.brainAccountChangePending,
    namedAccounts: (path: RegExp) =>
      network.mock.calls
        .filter(([input]) =>
          path.test(
            new URL(input instanceof Request ? input.url : String(input), location.href).pathname,
          ),
        )
        .map(([, init]) =>
          new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
        ),
  };
}

type Shell = Awaited<ReturnType<typeof openShell>>;

interface ShellRead {
  readonly read: string;
  readonly path: RegExp;
  readonly key: (shell: Shell) => QueryKey;
  readonly fetch: (shell: Shell) => Promise<unknown>;
  readonly ownAnswer: unknown;
  readonly answerForKim: (shell: Shell) => void;
}

const SHELL_READS: readonly ShellRead[] = [
  {
    read: 'workspaces',
    path: /^\/v1\/workspaces$/,
    key: (shell) => shell.queries.workspaces().queryKey,
    fetch: (shell) => shell.readShellQuery(shell.queries.workspaces()),
    ownAnswer: {
      items: [expect.objectContaining({ id: SAM_WORKSPACE.workspaceId })],
      nextCursor: null,
    },
    answerForKim: (shell) => {
      shell.settings.workspaces = shell.settings.workspaces.map((workspace) => ({
        ...workspace,
        id: 'ws_kim_team',
        name: "Kim's team",
        alias: 'kims-team',
      }));
    },
  },
  {
    read: 'project',
    path: new RegExp(`/brains/${SAM_BRAIN.brainId}$`),
    key: (shell) => shell.queries.brain(SAM_BRAIN.brainId).queryKey,
    fetch: (shell) => shell.readShellQuery(shell.queries.brain(SAM_BRAIN.brainId)),
    ownAnswer: expect.objectContaining({
      id: SAM_BRAIN.brainId,
      capabilities: expect.objectContaining({ edit: { allowed: true, reasons: [] } }),
    }),
    answerForKim: (shell) => {
      shell.settings.setBrainRole(SAM_BRAIN.brainId, 'viewer');
    },
  },
  {
    read: 'projects',
    path: /^\/v1\/workspaces\/[^/]+\/brains$/,
    key: (shell) => shell.queries.brains(SAM_WORKSPACE.workspaceId).queryKey,
    fetch: (shell) => shell.readShellQuery(shell.queries.brains(SAM_WORKSPACE.workspaceId)),
    ownAnswer: {
      items: [expect.objectContaining({ id: SAM_BRAIN.brainId })],
      nextCursor: null,
      reopening: false,
    },
    answerForKim: (shell) => {
      shell.settings.brains.clear();
    },
  },
  {
    read: 'unread count',
    path: /^\/v1\/me\/notifications$/,
    key: (shell) => shell.queries.unreadCount(null).queryKey,
    fetch: (shell) => shell.readShellQuery(shell.queries.unreadCount(null)),
    ownAnswer: 3,
    answerForKim: (shell) => {
      shell.notifications.items = unreadNotifications(7, {
        workspaceId: SAM_WORKSPACE.workspaceId,
      });
    },
  },
  {
    read: 'new notifications',
    path: /^\/v1\/me\/notifications$/,
    key: (shell) => shell.queries.newNotifications().queryKey,
    fetch: (shell) => shell.readShellQuery(shell.queries.newNotifications()),
    ownAnswer: {
      mark: { at: expect.any(Number), ids: [expect.any(String)] },
      items: [],
      overflowed: false,
      serverNow: expect.any(Number),
    },
    answerForKim: (shell) => {
      shell.notifications.items.push(
        ...unreadNotifications(2, { workspaceId: SAM_WORKSPACE.workspaceId }),
      );
    },
  },
];

describe.each(SHELL_READS)("the shell's $read read", (shellRead) => {
  test("names the page's account and keeps the answer under that account's key", async () => {
    const shell = await openShell();

    await shellRead.fetch(shell);

    expect({
      namedAccounts: shell.namedAccounts(shellRead.path),
      held: shell.queryClient.getQueryData(shellRead.key(shell)),
      accountChanged: shell.accountChanged(),
    }).toEqual({
      namedAccounts: [shell.accountId],
      held: shellRead.ownAnswer,
      accountChanged: false,
    });
  });

  test("after another account signs in, is refused, keeps that account's answer out of the page's key, and counts as an account change", async () => {
    const shell = await openShell();
    await shellRead.fetch(shell);
    const key = shellRead.key(shell);
    const ownAnswer = shell.queryClient.getQueryData(key);
    expect(ownAnswer).toEqual(shellRead.ownAnswer);
    const sentBefore = shell.namedAccounts(shellRead.path).length;

    shell.settings.account = { ...SETTINGS_API_ACCOUNT, ...KIM };
    shellRead.answerForKim(shell);
    await shell.queryClient.refetchQueries({ queryKey: key, type: 'all' });

    expect([undefined, ownAnswer]).toContainEqual(shell.queryClient.getQueryData(key));
    expect({
      namedAccounts: shell.namedAccounts(shellRead.path).slice(sentBefore),
      accountChanged: shell.accountChanged(),
    }).toEqual({ namedAccounts: [shell.accountId], accountChanged: true });
  });
});

test('an unnamed /v1/me answer for another account, raced by a read that bound the page first, keeps the page named for the first account and the account question open through a brain switch', async () => {
  const page = await openPage('/');
  const settings = installSettingsApi();
  installed = settings;
  answerPageFetchFromTestRealm(page);
  const { installClientFetchWrapper, session, switchBrainScope, shellData } =
    await loadShellModules(page);
  const { readSignedInAccount, recheckShellAccountSession } = shellData;
  installClientFetchWrapper();
  const firstRead = settings.hold('me.get', { phase: 'request' });
  const answeredLater = readSignedInAccount();
  await firstRead.reached;
  expect(await recheckShellAccountSession()).toBe('alive');

  settings.account = { ...SETTINGS_API_ACCOUNT, ...KIM };
  firstRead.release();

  await Promise.allSettled([answeredLater]);
  expect(session.brainAccountChangePending()).toBe(true);
  expect(await recheckShellAccountSession()).toBe('unknown');
  expect(
    settings.requests
      .filter((request) => request.operation === 'me.get')
      .map((request) =>
        new Headers(request.init.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      ),
  ).toEqual([null, null, SETTINGS_API_ACCOUNT.userId]);
  switchBrainScope({ brainPath: shellBrainPath(SAM_WORKSPACE.alias, SAM_BRAIN.alias) });
  expect(session.brainAccountChangePending()).toBe(true);
});
