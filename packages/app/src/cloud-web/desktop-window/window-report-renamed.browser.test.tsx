import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { WindowReport } from '@inkeep/openknowledge-core/shell-bridge';
import { waitFor } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { clients } from '@/lib/data/clients/installed-clients';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from '../cloud-web-shell.test-helper';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const WIKI_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const WIKI_BRAIN_ID = issued(parseCloudBrainId(WIKI_ID));
const WIKI = {
  brainId: WIKI_ID,
  workspaceId: ACME.workspaceId,
  name: 'Wiki',
  alias: 'wiki',
  audience: 'team' as const,
  lastOpenedAt: '2026-11-17T10:00:00.000Z',
};

const ROADMAP_ID = '9b2f6c1e-5d4a-4e3b-8c7d-1a2b3c4d5e6f';
const ROADMAP = {
  brainId: ROADMAP_ID,
  workspaceId: ACME.workspaceId,
  name: 'Roadmap',
  alias: 'roadmap',
  status: 'pending' as const,
};

afterEach(cleanupCloudWeb);

function openDesktopWindowAt(path: string, prepare?: (fake: SettingsApiFake) => void) {
  const bridge = installDesktopBridgeStandIn({
    windowKind: 'main',
    otherMembers: {
      signalThemeApplied: () => {},
      editor: { notifyViewMenuStateChanged: () => {} },
    },
  });
  const shell = renderCloudWebAt(
    path,
    { workspaces: [ACME], brains: [WIKI, ROADMAP] },
    serverAnswer,
    prepare,
    { windowKind: 'main' },
  );
  const account = { server: clients().cloudServer, accountId: shell.fake.account?.userId ?? '' };
  const brainShown = (brainId: string, name: string, alias: string): WindowReport => ({
    view: {
      kind: 'brain',
      brain: {
        host: 'cloud',
        account,
        workspaceId: ACME.workspaceId,
        brainId: issued(parseCloudBrainId(brainId)),
      },
      name,
      path: `/acme/${alias}`,
    },
    toasts: { host: 'cloud', account, workspaceId: ACME.workspaceId },
  });
  return { ...shell, bridge, brainShown };
}

function serverAnswer(url: URL): Promise<Response> | undefined {
  if (!url.pathname.endsWith('/server')) return undefined;
  return Promise.resolve(
    Response.json({
      serverInstanceId: 'fixture',
      runtimeVersion: '0.0.0-unknown',
      protocolVersion: 1,
      serves: {
        history: false,
        comments: false,
        search: false,
        uploads: false,
        trash: false,
        deleteUndo: false,
        linkGraph: false,
        agentThreads: false,
        skillMoves: false,
      },
      uploadLimits: null,
      trashRetentionDays: null,
      collaborationKeepAlive: null,
      editorOpenByteLimit: null,
    }),
  );
}

function renameBrain(fake: SettingsApiFake): void {
  const state = fake.brains.get(WIKI_ID);
  if (state === undefined) throw new Error('the fixture brain was not seeded');
  state.brain = { ...state.brain, alias: 'team-wiki', name: 'Team wiki' };
}

function renameWorkspaceAndBrain(fake: SettingsApiFake): void {
  fake.workspaces = fake.workspaces.map((workspace) =>
    workspace.id === ACME.workspaceId
      ? { ...workspace, alias: 'acme-co', name: 'Acme Co' }
      : workspace,
  );
  const state = fake.brains.get(WIKI_ID);
  if (state === undefined) throw new Error('the fixture brain was not seeded');
  state.brain = { ...state.brain, name: 'Team wiki' };
}

test.each([
  ['the brain', renameBrain, 'Team wiki · Acme · OpenKnowledge', '/acme/team-wiki'],
  [
    'its workspace',
    renameWorkspaceAndBrain,
    'Team wiki · Acme Co · OpenKnowledge',
    '/acme-co/wiki',
  ],
])(
  'a desktop window on a Cloud brain goes on reporting that brain, and showing it, under its new names, when the directory gives %s a new alias',
  async (_renamed, rename, title, currentPath) => {
    const bridge = installDesktopBridgeStandIn({
      windowKind: 'main',
      otherMembers: {
        signalThemeApplied: () => {},
        editor: { notifyViewMenuStateChanged: () => {} },
      },
    });
    const { fake, shownAt } = renderCloudWebAt(
      '/acme/wiki/',
      { workspaces: [ACME], brains: [WIKI] },
      serverAnswer,
      undefined,
      { windowKind: 'main' },
    );
    await shownAt('/acme/wiki/');
    const account = { server: clients().cloudServer, accountId: fake.account?.userId ?? '' };
    const shown = (name: string, renamed: { currentPath?: string } = {}): WindowReport => ({
      view: {
        kind: 'brain',
        brain: { host: 'cloud', account, workspaceId: ACME.workspaceId, brainId: WIKI_BRAIN_ID },
        name,
        path: '/acme/wiki',
        ...renamed,
      },
      toasts: { host: 'cloud', account, workspaceId: ACME.workspaceId },
    });
    await waitFor(() =>
      expect(bridge.requests.reports.at(-1)).toEqual(shown('Wiki', { currentPath: '/acme/wiki' })),
    );
    const before = bridge.requests.reports.length;

    rename(fake);
    await queryClient.refetchQueries();

    await waitFor(() =>
      expect(bridge.requests.reports.at(-1)).toEqual(shown('Team wiki', { currentPath })),
    );
    await waitFor(() => expect(document.title).toBe(title));
    expect(
      bridge.requests.reports
        .slice(before)
        .filter((report) => report.view.kind !== 'brain' || report.view.brain.brainId !== WIKI_ID),
    ).toEqual([]);
  },
);

test('a desktop window on a Cloud brain that is still setting up reports that brain', async () => {
  const { bridge, shownAt, brainShown } = openDesktopWindowAt('/acme/roadmap/');
  await shownAt('/acme/roadmap/');

  await waitFor(() =>
    expect(bridge.requests.reports.at(-1)).toEqual(brainShown(ROADMAP_ID, 'Roadmap', 'roadmap')),
  );
});

test('a desktop window reports its Cloud brain under the name the page opened it with while the brain list has not answered', async () => {
  let list: ReturnType<SettingsApiFake['hold']> | undefined;
  const { bridge, shownAt, brainShown } = openDesktopWindowAt('/acme/wiki/', (fake) => {
    list = fake.hold('brains.list', { phase: 'answer' });
  });
  await shownAt('/acme/wiki/');
  await list?.reached;

  await waitFor(() =>
    expect(bridge.requests.reports.at(-1)).toEqual(brainShown(WIKI_ID, 'Wiki', 'wiki')),
  );
  list?.release();
});

test('a desktop window that moves from a Cloud brain to one the Cloud refuses reports that it shows no brain, in that workspace', async () => {
  const { bridge, router, fake, shownAt, brainShown } = openDesktopWindowAt('/acme/wiki/');
  await shownAt('/acme/wiki/');
  await waitFor(() =>
    expect(bridge.requests.reports.at(-1)).toEqual(brainShown(WIKI_ID, 'Wiki', 'wiki')),
  );

  await router.navigate({
    to: '/$workspace/$brain/',
    params: { workspace: 'acme', brain: 'restricted' },
  });
  await shownAt('/acme/restricted/');

  const account = { server: clients().cloudServer, accountId: fake.account?.userId ?? '' };
  const acme = { host: 'cloud', account, workspaceId: ACME.workspaceId } as const;
  await waitFor(() =>
    expect(bridge.requests.reports.at(-1)).toEqual({
      view: { kind: 'other', place: acme },
      toasts: acme,
    }),
  );
});
