import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type { CloudFolderState, OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import {
  brainCapabilities,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  DESKTOP_CLOUD_SERVER,
  openDesktopWindow,
} from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { shellWindowOf } from '@/cloud-web/desktop-window/start-desktop-window';
import { windowBridge } from '@/cloud-web/desktop-window/window-bridge';
import { TEAMS_PRO_PLAN } from '@/lib/plan-offers.test-helper';
import { filesAnswer } from '@/test-utils/file-items.test-helper';
import { _resetAppliedWindowView, appliedWindowView } from './applied-window-report';
import { _resetCloudFolderState, getCloudFolderState } from './cloud-folder-state';
import { queryClient } from './data/query-client';
import { answerAsAnEmptyCloudBrain } from './desktop-cloud-host.test-helper';

const ACCOUNT_ID = 'usr_ada';
const MEMBER_ANSWER = workspaceCapabilities(
  workspaceCapabilityInputs({
    permissions: { membership: 'applied', granted: new Set(['can_create_brains']) },
  }),
).capabilities;
const WORKSPACE = {
  id: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  description: '',
  role: 'member',
  kind: 'team',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  plan: TEAMS_PRO_PLAN,
  trial: null,
  billing: null,
  basePlanId: null,
  capabilities: { ...MEMBER_ANSWER, leave: { allowed: true, reasons: [] } },
} as const;

function brain(id: string, alias: string, name: string) {
  const brainId = parseCloudBrainId(id);
  if (brainId === undefined) throw new Error('The fixture needs a Cloud brain ID.');
  return {
    id: brainId,
    workspaceId: WORKSPACE.id,
    alias,
    description: '',
    name,
    audience: 'team',
    status: 'ready' as const,
    origin: null,
    collabUrl: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
    lastOpenedAt: null,
    url: `${DESKTOP_CLOUD_SERVER}/acme/${alias}/`,
  };
}

const PLANS = brain('0195ca00-0000-7000-8000-000000000001', 'plans', 'Plans');
const ATLAS = brain('0195ca00-0000-7000-8000-000000000002', 'atlas', 'Atlas');

function folderOf(brainId: string, name: string): CloudFolderState {
  return {
    projectUrl: cloudBrainBaseUrl(DESKTOP_CLOUD_SERVER, brainId),
    folder: `/Users/ada/${name}`,
    phase: 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck: [],
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 0,
  };
}

function cloudUrlOf(view: WindowView): string | null {
  return view.kind === 'brain' && view.brain.host === 'cloud'
    ? cloudBrainBaseUrl(view.brain.account.server, view.brain.brainId)
    : null;
}

afterEach(() => {
  cleanup();
  _resetCloudFolderState();
  _resetAppliedWindowView();
  queryClient.clear();
  vi.unstubAllGlobals();
});

test.each(['immediate', 'held'])(
  'asks for the folder only after the report on first open, and again on return (%s return report)',
  async (timing) => {
    let plansFolder = folderOf(PLANS.id, PLANS.name);
    const atlasFolder = folderOf(ATLAS.id, ATLAS.name);
    const firstReport = Promise.withResolvers<'apply' | 'cancel'>();
    const returningReport = Promise.withResolvers<'apply' | 'cancel'>();
    const onFolderState = vi.fn(() => () => {});
    let heldPlansReport: Promise<'apply' | 'cancel'> | null = firstReport.promise;
    let plansReportRequested = false;
    let shown: string | null = null;
    const asks: string[] = [];
    onTestFinished(() => {
      firstReport.resolve('cancel');
      returningReport.resolve('cancel');
    });
    const desktop = await openDesktopWindow({
      windowKind: 'main',
      startTarget: {
        kind: 'brain',
        brain: { host: 'cloud', server: DESKTOP_CLOUD_SERVER, brainId: PLANS.id },
      },
      answers: { recentBrains: () => [] },
      beforeStart: () => {
        const bridge = windowBridge();
        const report = vi
          .spyOn(shellWindowOf(bridge), 'report')
          .mockImplementation(async ({ view }) => {
            const brainUrl = cloudUrlOf(view);
            if (heldPlansReport !== null && brainUrl === plansFolder.projectUrl) {
              plansReportRequested = true;
              if ((await heldPlansReport) === 'cancel')
                throw new Error('The test ended while the window report was still held.');
            }
            shown = brainUrl;
          });
        onTestFinished(() => report.mockRestore());
        Object.assign(bridge.cloud, {
          async getFolderState({ projectUrl: brainUrl }) {
            asks.push(brainUrl);
            if (shown !== brainUrl)
              throw new Error("Folder sync actions can only access this window's brain.");
            return (
              [plansFolder, atlasFolder].find((state) => state.projectUrl === brainUrl) ?? null
            );
          },
          onFolderState,
        } satisfies Pick<OkDesktopBridge['cloud'], 'getFolderState' | 'onFolderState'>);
      },
      prepare: (endpoint) => {
        endpoint.answerLocal('account.get', () => ({
          kind: 'signed_in',
          cloudOrigin: DESKTOP_CLOUD_SERVER,
          accountId: ACCOUNT_ID,
          email: null,
          saved: true,
        }));
        endpoint.answerLocal('brains.list', () => ({ items: [], nextCursor: null }));
        endpoint.answerLocal('cloudRelease.get', () => ({ kind: 'current' }));
        endpoint.answerLocal('device.skills.list', () => ({
          items: [],
          etag: null,
          hostAliases: {},
          nextCursor: null,
        }));
        endpoint.answerCloud('me.get', () => ({
          userId: ACCOUNT_ID,
          email: 'ada@example.com',
          name: 'Ada',
          image: null,
          imageSource: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          companyDomain: null,
          deactivatedAt: null,
        }));
        endpoint.answerCloud('workspaces.list', () => ({ items: [WORKSPACE], nextCursor: null }));
        endpoint.answerCloud('workspaces.get', () => WORKSPACE);
        endpoint.answerCloud('brains.list', () => ({ items: [PLANS, ATLAS], nextCursor: null }));
        const listedBrain = (request: Request) =>
          request.url.includes(ATLAS.id) || request.url.includes('/atlas') ? ATLAS : PLANS;
        endpoint.answerCloud('brains.get', (request) => Response.json(listedBrain(request)));
        endpoint.answerCloud('workspaces.brains.get', (request) =>
          Response.json({
            ...listedBrain(request),
            ...brainCapabilities({ kind: 'role', role: 'viewer', workspaceReadOnly: false }),
          }),
        );
        for (const operation of [
          'me.sharedDocuments.list',
          'me.invitations.list',
          'me.joinableWorkspaces.list',
          'me.notifications.list',
          'me.settings.get',
          'me.settings.themes.list',
          'plans.list',
          'trialOffers.list',
        ] as const)
          endpoint.answerCloud(operation, () => endpoint.stateAnswer('cloud_unreachable'));
        endpoint.answerCloud('me.brains.markOpened', (request) => ({
          brainId: listedBrain(request).id,
          lastOpenedAt: '2026-01-01T00:00:00.000Z',
        }));
        endpoint.answerCloud('brains.server.get', () => ({
          serverInstanceId: 'test-server',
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
        }));
        endpoint.answerCloud('brains.files.list', filesAnswer([]));
        endpoint.answerCloud('brains.space.get', () => ({
          state: 'ok',
          usedBytes: 0,
          sampledAt: '2026-01-01T00:00:00.000Z',
        }));
        vi.stubGlobal('WebSocket', endpoint.inputs.relaySocket);
        endpoint.answerRelay((relay) => relay.join());
        answerAsAnEmptyCloudBrain(endpoint);
      },
    });

    await desktop.shownAt('/acme/plans/');
    await expect.poll(() => plansReportRequested).toBe(true);
    await expect.poll(() => onFolderState.mock.calls.length).toBeGreaterThan(0);
    expect(shown).toBeNull();
    expect(asks).toEqual([]);
    heldPlansReport = null;
    firstReport.resolve('apply');
    await expect.poll(appliedWindowView).toMatchObject({
      kind: 'brain',
      brain: { brainId: PLANS.id },
    });
    await expect.poll(() => getCloudFolderState(plansFolder.projectUrl)).toEqual(plansFolder);

    await desktop.router.navigate({
      to: '/$workspace/$brain/',
      params: { workspace: 'acme', brain: 'atlas' },
    });
    await desktop.shownAt('/acme/atlas/');
    await expect.poll(() => getCloudFolderState(atlasFolder.projectUrl)).toEqual(atlasFolder);
    expect(shown).toBe(atlasFolder.projectUrl);
    expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl]);

    plansFolder = { ...plansFolder, folder: '/Users/ada/Moved Plans', updatedAt: 1 };
    const subscriptionsBeforeReturn = onFolderState.mock.calls.length;
    heldPlansReport = timing === 'held' ? returningReport.promise : null;
    await desktop.router.navigate({
      to: '/$workspace/$brain/',
      params: { workspace: 'acme', brain: 'plans' },
    });
    await desktop.shownAt('/acme/plans/');
    if (heldPlansReport !== null) {
      await expect
        .poll(() => onFolderState.mock.calls.length)
        .toBeGreaterThan(subscriptionsBeforeReturn);
      expect(shown).toBe(atlasFolder.projectUrl);
      expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl]);
      returningReport.resolve('apply');
    }
    await expect.poll(() => getCloudFolderState(plansFolder.projectUrl)).toEqual(plansFolder);
    expect(asks).toEqual([plansFolder.projectUrl, atlasFolder.projectUrl, plansFolder.projectUrl]);
  },
);
