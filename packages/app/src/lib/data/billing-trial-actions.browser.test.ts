import { refusalData } from '@inkeep/openknowledge-core/public-api';
import { LAUNCH_TRIAL_ENDS_AT } from '@inkeep/openknowledge-core/public-api-values';
import { MutationObserver, type QueryClient, QueryObserver } from '@tanstack/react-query';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { shellQueries } from '@/cloud-web/shell-data';
import { PLAN_IDS } from '@/lib/plan-offers.test-helper';
import { type BillingTrialChange, billingTrialChangeOptions } from './billing-trial-actions';
import { createQueryClient } from './query-client';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
  type SettingsApiOperation,
  type SettingsApiUsageLimits,
  type SettingsApiWorkspaceSeed,
} from './settings-api.test-helper';
import type { SettingsLayerScope } from './settings-keys';
import { workspaceListReadOptions } from './settings-reads';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';

const ACCOUNT_ID = SETTINGS_API_ACCOUNT.userId;
const WORKSPACE_ID = 'ws_sam';
const SCOPE: SettingsLayerScope<'workspace'> = {
  layer: 'workspace',
  accountId: ACCOUNT_ID,
  workspaceId: WORKSPACE_ID,
};
const GB = 1_000_000_000;
const MAX_TRIAL = {
  id: PLAN_IDS.max,
  name: 'Max',
  basePlanId: PLAN_IDS.creator,
  trial: { status: 'active', endsAt: LAUNCH_TRIAL_ENDS_AT },
};
const CREATOR_LEFT = {
  id: PLAN_IDS.creator,
  name: 'Creator',
  basePlanId: PLAN_IDS.creator,
  trial: { status: 'ended_early', endsAt: LAUNCH_TRIAL_ENDS_AT },
};
const BRAIN_ID = '2a6d9e1c-7b3f-4c8a-9e5d-0f1b2c3d4e5a';

const MAX_STORAGE = { documentStorage: 10 * GB, assetStorage: 50 * GB } as const;
const CREATOR_STORAGE = { documentStorage: 2 * GB, assetStorage: 10 * GB } as const;

const host = createSameOriginSettingsWriteHost();

function install(plan: SettingsApiWorkspaceSeed['plan'], seeded: SettingsApiUsageLimits) {
  const fake = installSettingsApi({
    workspaces: [
      {
        workspaceId: WORKSPACE_ID,
        name: 'Sam',
        alias: 'sam',
        role: 'owner',
        kind: 'personal',
        plan,
        usageLimits: seeded,
      },
    ],
    privateBrains: [
      { brainId: BRAIN_ID, workspaceId: WORKSPACE_ID, storedBytes: { text: GB, files: GB } },
    ],
  });
  const client = createQueryClient();
  client.mount();
  onTestFinished(() => {
    client.clear();
    client.unmount();
    vi.unstubAllGlobals();
    fake.uninstall();
  });
  return { fake, client };
}

function planRead({
  id,
  name,
  trial,
}:
  | typeof MAX_TRIAL
  | typeof CREATOR_LEFT
  | {
      readonly id: string;
      readonly name: string;
      readonly trial: null;
    }) {
  return { plan: { id, name }, trial: trial === null ? null : { ...trial, planId: PLAN_IDS.max } };
}

function watchPlanReads(client: QueryClient) {
  const reads = {
    list: new QueryObserver(client, workspaceListReadOptions(host, SCOPE)),
    storage: new QueryObserver(client, shellQueries(ACCOUNT_ID).workspaceUsage(WORKSPACE_ID)),
  };
  const stops = [reads.list, reads.storage].map((observer) => observer.subscribe(() => {}));
  onTestFinished(() => {
    for (const stop of stops) stop();
  });
  return {
    loaded: (...names: readonly (keyof typeof reads)[]) =>
      vi.waitFor(() => {
        for (const name of names) expect(reads[name].getCurrentResult().isSuccess).toBe(true);
      }),
    storedPlan: () => reads.storage.getCurrentResult().data,
    listedPlan: () =>
      reads.list.getCurrentResult().data?.items.find((entry) => entry.id === WORKSPACE_ID),
    storage: () => {
      const usage = reads.storage.getCurrentResult().data?.usage;
      return (
        usage && {
          documentStorage: usage.documentStorage.limit,
          assetStorage: usage.assetStorage.limit,
        }
      );
    },
  };
}

function readCounts(fake: SettingsApiFake) {
  const count = (operation: SettingsApiOperation) =>
    fake.requests.filter((request) => request.operation === operation).length;
  return {
    list: count('workspaces.list'),
    storage: count('workspaces.get'),
  };
}

function changeTrial(client: QueryClient, change: BillingTrialChange) {
  return new MutationObserver(client, billingTrialChangeOptions(host, SCOPE, change)).mutate();
}

describe('leaving and rejoining the launch trial from the app', () => {
  test.each([
    {
      change: 'ended_early' as const,
      label: 'leaving the trial',
      before: MAX_TRIAL,
      plan: CREATOR_LEFT,
      storageBefore: MAX_STORAGE,
      storageAfter: CREATOR_STORAGE,
    },
    {
      change: 'active' as const,
      label: 'rejoining the trial',
      before: CREATOR_LEFT,
      plan: MAX_TRIAL,
      storageBefore: CREATOR_STORAGE,
      storageAfter: MAX_STORAGE,
    },
  ])(
    'after $label, the workspace list and storage already show the new plan when it reports success',
    async ({ change, before, plan, storageBefore, storageAfter }) => {
      const { fake, client } = install(before, storageBefore);
      const reads = watchPlanReads(client);
      await reads.loaded('list', 'storage');
      expect(reads.storage()).toEqual(storageBefore);
      expect(readCounts(fake)).toEqual({ list: 1, storage: 1 });
      fake.setUsageLimits(WORKSPACE_ID, storageAfter);

      const answer = await changeTrial(client, change);

      expect(answer).toEqual({ ...plan.trial, planId: PLAN_IDS.max });
      expect(reads.listedPlan()).toMatchObject(planRead(plan));
      expect(reads.storedPlan()).toMatchObject(planRead(plan));
      expect(reads.storage()).toEqual(storageAfter);
      expect(readCounts(fake)).toEqual({ list: 2, storage: 2 });
    },
  );

  test('keeps the workspace reads as the server last answered them, plan and trial together, until they refresh', async () => {
    const { fake, client } = install(MAX_TRIAL, MAX_STORAGE);
    const reads = watchPlanReads(client);
    await reads.loaded('list', 'storage');
    const listRefresh = fake.hold('workspaces.list');
    const storageRefresh = fake.hold('workspaces.get');

    const changing = changeTrial(client, 'ended_early');
    await Promise.all([listRefresh.reached, storageRefresh.reached]);

    expect(reads.listedPlan()).toMatchObject(planRead(MAX_TRIAL));
    expect(reads.storedPlan()).toMatchObject(planRead(MAX_TRIAL));
    listRefresh.release();
    storageRefresh.release();
    await changing;
    expect(reads.listedPlan()).toMatchObject(planRead(CREATOR_LEFT));
  });

  test('a refused change still refreshes the reads, so the page catches up with a trial that already ended', async () => {
    const { fake, client } = install(MAX_TRIAL, MAX_STORAGE);
    const reads = watchPlanReads(client);
    await reads.loaded('list', 'storage');
    const creator = {
      id: PLAN_IDS.creator,
      name: 'Creator',
      basePlanId: PLAN_IDS.creator,
      trial: null,
    };
    fake.setBilling(WORKSPACE_ID, { plan: creator });
    fake.setUsageLimits(WORKSPACE_ID, CREATOR_STORAGE);
    fake.failNext('workspaces.trial.update', {
      status: 409,
      data: { ...refusalData({ reason: 'trial_ended' }), reasons: ['trial_ended'] },
    });

    await expect(changeTrial(client, 'ended_early')).rejects.toThrow();

    await vi.waitFor(() => {
      expect(reads.listedPlan()).toMatchObject(planRead(creator));
      expect(reads.storedPlan()).toMatchObject(planRead(creator));
      expect(reads.storage()).toEqual(CREATOR_STORAGE);
    });
    expect(readCounts(fake)).toEqual({ list: 2, storage: 2 });
  });

  test('a Storage row whose first load is still waiting when the trial ends shows the new limits, not the answer it was waiting for', async () => {
    const { fake, client } = install(MAX_TRIAL, MAX_STORAGE);
    const firstStorageLoad = fake.hold('workspaces.get').reached;
    const reads = watchPlanReads(client);
    await firstStorageLoad;
    await reads.loaded('list');
    fake.setUsageLimits(WORKSPACE_ID, CREATOR_STORAGE);

    await changeTrial(client, 'ended_early');

    expect(reads.storage()).toEqual(CREATOR_STORAGE);
    expect(readCounts(fake).storage).toBe(2);
  });
});
