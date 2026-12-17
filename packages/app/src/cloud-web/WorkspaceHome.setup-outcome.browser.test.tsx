import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import {
  brainCapabilities,
  workspaceCapabilities,
  workspaceCapabilityInputs,
} from '@inkeep/openknowledge-core/public-api';
import { focusManager } from '@tanstack/react-query';
import { act, screen, waitFor, within } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { prosemirrorJSONToYXmlFragment } from '@tiptap/y-tiptap';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { followPendingBrain } from '@/components/launcher/pending-brain-follower';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from '@/editor/client-persistence';
import { sharedExtensions } from '@/editor/extensions/shared';
import { pageCloudServer } from '@/lib/data/clients/web-clients';
import { queryClient } from '@/lib/data/query-client';
import {
  SETTINGS_API_ACCOUNT,
  type SettingsApiBrainSeed,
  type SettingsApiFake,
} from '@/lib/data/settings-api.test-helper';
import {
  notePendingWriting,
  readPendingBrains,
  recordAcceptedBrain,
} from '@/lib/pending-brain-record';
import { listPendingWriting } from '@/lib/pending-brain-recovery';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { cloudBrainStorageScope } from '@/lib/storage-scope';
import {
  cleanupCloudWeb,
  prepareCloudWebPage,
  renderCloudWebAt,
} from './cloud-web-shell.test-helper';
import { accountApiOf, shellQueries } from './shell-data';

routeQueryFocusToReturns(focusManager);

const ACCOUNT = SETTINGS_API_ACCOUNT.id;
const ACME = { workspaceId: 'ws_acme', name: 'Acme', alias: 'acme' };
const HANDBOOK: SettingsApiBrainSeed = {
  brainId: 'b0000019-0000-4000-8000-000000000000',
  workspaceId: ACME.workspaceId,
  name: 'Handbook',
  alias: 'handbook',
};
const SAVED = {
  brainId: '3a4b5c6d-7e8f-4a0b-9c1d-2e3f4a5b6c7d',
  alias: 'field-notes',
  name: 'Field Notes',
};
const REFUSED_READ = '[launcher] project creation status read refused';
const OUTCOME_WITHIN_MS = 5000;

afterEach(async () => {
  vi.useRealTimers();
  cleanupCloudWeb();
  vi.restoreAllMocks();
  for (const { name } of await indexedDB.databases())
    if (name !== undefined)
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.deleteDatabase(name);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error);
      });
});

function acceptSaved(): number {
  const createdAt = Date.now();
  recordAcceptedBrain(ACCOUNT, {
    brainId: SAVED.brainId,
    workspaceId: ACME.workspaceId,
    workspaceAlias: ACME.alias,
    alias: SAVED.alias,
    name: SAVED.name,
    createdAt,
    audience: 'team',
  });
  notePendingWriting(ACCOUNT, SAVED.brainId);
  return createdAt;
}

async function writeDuringSetup(markdown: string) {
  prepareCloudWebPage();
  acceptSaved();
  await keepWriting(markdown);
}

async function keepWriting(markdown: string) {
  const doc = new Y.Doc();
  const json = new MarkdownManager({ extensions: sharedExtensions }).parse(markdown);
  prosemirrorJSONToYXmlFragment(getSchema(sharedExtensions), json, doc.getXmlFragment('default'));
  const persistence = createClientPersistence({
    accountId: ACCOUNT,
    storageScope: cloudBrainStorageScope(
      { server: pageCloudServer(), accountId: ACCOUNT },
      SAVED.brainId,
    ),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId: '',
    documentPath: 'untitled',
    doc,
  });
  await persistence.whenSynced;
  await persistence.flushFullState();
  await persistence.destroy();
  doc.destroy();
}

function failedSetup() {
  return {
    kind: 'cloud' as const,
    id: SAVED.brainId,
    audience: 'team' as const,
    workspaceId: ACME.workspaceId,
    name: SAVED.name,
    alias: SAVED.brainId,
    description: '',
    status: 'failed' as const,
    origin: null,
    url: null,
    collabUrl: null,
    createdAt: '2026-12-05T10:00:00.000Z',
    updatedAt: '2026-12-05T10:10:00.000Z',
    lastOpenedAt: null,
    owners: [],
    ...brainCapabilities({ kind: 'creation_failed' }),
  };
}

function listReady(fake: SettingsApiFake) {
  const template = fake.brains.get(HANDBOOK.brainId);
  if (template === undefined) throw new Error('Handbook was not seeded');
  fake.brains.set(SAVED.brainId, {
    ...template,
    brain: {
      ...template.brain,
      id: SAVED.brainId,
      name: SAVED.name,
      alias: SAVED.alias,
      status: 'ready',
    },
  });
}

function listReads(fake: SettingsApiFake): number {
  return fake.requests.filter((request) => request.operation === 'brains.list').length;
}

function statusReads(fake: SettingsApiFake): number {
  return fake.requests.filter(
    (request) => request.operation === 'brains.get' && request.params.brainId === SAVED.brainId,
  ).length;
}

function listAnswers(): number {
  return (
    queryClient.getQueryState(shellQueries(ACCOUNT).brains(ACME.workspaceId).queryKey)
      ?.dataUpdateCount ?? 0
  );
}

function holdStatusRead(fake: SettingsApiFake) {
  return fake.hold('brains.get', {
    only: (request) => request.params.brainId === SAVED.brainId,
  });
}

function watchRefusedReads() {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  return () =>
    warn.mock.calls.filter(
      ([message, detail]) => message === REFUSED_READ && detail?.brainId === SAVED.brainId,
    ).length;
}

function home() {
  return within(screen.getByRole('main'));
}

function phaseOfSaved(): string | undefined {
  return readPendingBrains(ACCOUNT).find((record) => record.brainId === SAVED.brainId)?.phase;
}

async function homeAfterRefusedRead() {
  await writeDuringSetup('Notes from the field.\n');
  const refusedReads = watchRefusedReads();
  const { fake, shownAt } = renderCloudWebAt('/acme', { workspaces: [ACME], brains: [HANDBOOK] });
  await shownAt('/acme');
  await waitFor(() => expect(home().getByRole('link', { name: HANDBOOK.name })).toBeTruthy(), {
    timeout: OUTCOME_WITHIN_MS,
  });
  await waitFor(() => {
    expect(refusedReads()).toBeGreaterThanOrEqual(1);
    expect(refusedReads()).toBe(statusReads(fake));
  });
  expect(home().queryByRole('button', { name: 'Create it again with this writing' })).toBeNull();
  expect(phaseOfSaved()).toBe('accepted');
  return { fake, refusedReads };
}

const FRESH_READS = [
  {
    name: 'the person returns to the window',
    send: async () =>
      act(() => {
        window.dispatchEvent(new Event('blur'));
        window.dispatchEvent(new Event('focus'));
      }),
  },
  {
    name: 'the person joins the workspace',
    send: async () =>
      act(() =>
        queryClient.invalidateQueries({
          queryKey: shellQueries(ACCOUNT).brains(ACME.workspaceId).queryKey,
        }),
      ),
  },
] as const;

async function freshListRead(fake: SettingsApiFake, send: () => Promise<unknown>) {
  const listed = listReads(fake);
  await send();
  await waitFor(() => expect(listReads(fake)).toBeGreaterThan(listed));
}

describe('Home in the same window, once the workspace can be read again after the status of a brain being set up could not be', () => {
  test('a fresh page load offers the writing back when setup failed', async () => {
    await writeDuringSetup('Notes from the field.\n');
    const { shownAt } = renderCloudWebAt(
      '/acme',
      { workspaces: [ACME], brains: [HANDBOOK] },
      undefined,
      (fake) => fake.failedCreations.set(SAVED.brainId, failedSetup()),
    );
    await shownAt('/acme');
    expect(
      await screen.findByRole(
        'button',
        { name: 'Create it again with this writing' },
        { timeout: OUTCOME_WITHIN_MS },
      ),
    ).toBeTruthy();
    expect(home().getByRole('link', { name: 'Review the writing' })).toBeTruthy();
  });

  test.each(FRESH_READS)(
    'offers the writing back without a reload when setup failed, once $name',
    async ({ send }) => {
      const { fake } = await homeAfterRefusedRead();

      fake.failedCreations.set(SAVED.brainId, failedSetup());
      await freshListRead(fake, send);

      expect(
        await screen.findByRole(
          'button',
          { name: 'Create it again with this writing' },
          { timeout: OUTCOME_WITHIN_MS },
        ),
      ).toBeTruthy();
      expect(home().getByRole('link', { name: 'Review the writing' })).toBeTruthy();
      expect(await listPendingWriting(ACCOUNT, SAVED.brainId)).toHaveLength(1);
    },
  );

  test.each(FRESH_READS)(
    'leaves the brain available and keeps the writing until it syncs when setup finished, once $name',
    async ({ send }) => {
      const { fake } = await homeAfterRefusedRead();

      listReady(fake);
      await freshListRead(fake, send);

      expect(await home().findByRole('link', { name: SAVED.name })).toBeTruthy();
      await waitFor(() => expect(phaseOfSaved()).toBe('ready'), { timeout: OUTCOME_WITHIN_MS });
      expect(home().queryByText('Setting up')).toBeNull();
      expect(
        home().queryByRole('button', { name: 'Create it again with this writing' }),
      ).toBeNull();
      expect(home().queryByRole('link', { name: 'Review the writing' })).toBeNull();
      expect(await listPendingWriting(ACCOUNT, SAVED.brainId)).toHaveLength(1);
    },
  );

  test.each(FRESH_READS)(
    'keeps the writing and offers no failed-setup actions when the brain still cannot be read, once $name',
    async ({ send }) => {
      const { fake, refusedReads } = await homeAfterRefusedRead();
      const refusedBefore = refusedReads();

      await freshListRead(fake, send);
      await waitFor(() => expect(refusedReads()).toBeGreaterThan(refusedBefore), {
        timeout: OUTCOME_WITHIN_MS,
      });

      expect(home().getByRole('link', { name: HANDBOOK.name })).toBeTruthy();
      expect(
        home().queryByRole('button', { name: 'Create it again with this writing' }),
      ).toBeNull();
      expect(home().queryByRole('link', { name: 'Review the writing' })).toBeNull();
      expect(await listPendingWriting(ACCOUNT, SAVED.brainId)).toHaveLength(1);
      expect(phaseOfSaved()).toBe('accepted');
    },
  );
});

async function homeWithPageLoadReadOut() {
  await writeDuringSetup('Notes from the field.\n');
  const refusedReads = watchRefusedReads();
  const pageLoadReads: ReturnType<SettingsApiFake['hold']>[] = [];
  const { fake, shownAt } = renderCloudWebAt(
    '/acme',
    { workspaces: [ACME], brains: [HANDBOOK] },
    undefined,
    (installed) => {
      pageLoadReads.push(holdStatusRead(installed));
    },
  );
  const [pageLoadRead] = pageLoadReads;
  if (pageLoadRead === undefined) throw new Error('the page-load status read was not held');
  await shownAt('/acme');
  await pageLoadRead.reached;
  await waitFor(() => expect(home().getByRole('link', { name: HANDBOOK.name })).toBeTruthy(), {
    timeout: OUTCOME_WITHIN_MS,
  });
  return { fake, refusedReads, pageLoadRead };
}

function joiningWorkspace(fake: SettingsApiFake): () => void {
  const joined = fake.workspaces;
  const joining = workspaceCapabilities(
    workspaceCapabilityInputs({
      membershipChangeUnsettled: true,
      billingConfigured: false,
      permissions: { membership: 'pending' },
    }),
  );
  fake.workspaces = joined.map((entry) => ({ ...entry, ...joining }));
  const listed = new Map(fake.brains);
  fake.brains.clear();
  return () => {
    fake.workspaces = joined;
    for (const [brainId, state] of listed) fake.brains.set(brainId, state);
  };
}

async function answerListWhileStatusReadIsOut(fake: SettingsApiFake, send: () => Promise<unknown>) {
  const answered = listAnswers();
  await freshListRead(fake, send);
  await waitFor(() => expect(listAnswers()).toBeGreaterThan(answered));
  expect(statusReads(fake)).toBe(1);
}

async function expectWritingOfferedBack(fake: SettingsApiFake, refusedReads: () => number) {
  await waitFor(() => expect(refusedReads()).toBe(1));
  expect(
    await screen.findByRole(
      'button',
      { name: 'Create it again with this writing' },
      { timeout: OUTCOME_WITHIN_MS },
    ),
  ).toBeTruthy();
  expect(home().getByRole('link', { name: 'Review the writing' })).toBeTruthy();
  expect(statusReads(fake)).toBe(2);
}

describe('Home in the same window, when the workspace list answers again while a status read of the brain being set up is still out', () => {
  test('a page load reads that status once when the list first answers while the read is out', async () => {
    const { fake, refusedReads, pageLoadRead } = await homeWithPageLoadReadOut();
    expect(listAnswers()).toBe(1);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pageLoadRead.release();
    await vi.waitFor(() => expect(refusedReads()).toBe(1));
    await vi.runOnlyPendingTimersAsync();
    vi.useRealTimers();
    const laterList = fake.hold('brains.list');
    await FRESH_READS[0].send();
    await laterList.reached;

    expect(statusReads(fake)).toBe(1);
    expect(phaseOfSaved()).toBe('accepted');
    laterList.release();
    await waitFor(() => expect(statusReads(fake)).toBe(2));
  });

  test.each(FRESH_READS)(
    'offers the writing back when setup failed and the page-load read could not tell, once $name',
    async ({ send }) => {
      const { fake, refusedReads, pageLoadRead } = await homeWithPageLoadReadOut();

      await answerListWhileStatusReadIsOut(fake, send);
      fake.failedCreations.set(SAVED.brainId, failedSetup());
      pageLoadRead.release();

      await expectWritingOfferedBack(fake, refusedReads);
    },
  );

  test.each(FRESH_READS)(
    'offers the writing back when setup failed and the read begun on creating the brain could not tell, once $name',
    async ({ send }) => {
      prepareCloudWebPage();
      await keepWriting('Notes from the field.\n');
      const refusedReads = watchRefusedReads();
      const { fake, shownAt } = renderCloudWebAt('/acme', {
        workspaces: [ACME],
        brains: [HANDBOOK],
      });
      await shownAt('/acme');
      await waitFor(() => expect(home().getByRole('link', { name: HANDBOOK.name })).toBeTruthy(), {
        timeout: OUTCOME_WITHIN_MS,
      });
      const creationRead = holdStatusRead(fake);
      const createdAt = acceptSaved();
      void followPendingBrain(accountApiOf(ACCOUNT), ACCOUNT, {
        brainId: SAVED.brainId,
        createdAt,
      });
      await creationRead.reached;

      await answerListWhileStatusReadIsOut(fake, send);
      fake.failedCreations.set(SAVED.brainId, failedSetup());
      creationRead.release();

      await expectWritingOfferedBack(fake, refusedReads);
    },
  );

  test('offers the writing back when setup failed and the page-load read could not tell, once joining the workspace finishes while that read is out', async () => {
    await writeDuringSetup('Notes from the field.\n');
    const refusedReads = watchRefusedReads();
    const pageLoadReads: ReturnType<SettingsApiFake['hold']>[] = [];
    let finishJoining = () => {};
    const { fake, shownAt } = renderCloudWebAt(
      '/acme',
      { workspaces: [ACME], brains: [HANDBOOK] },
      undefined,
      (installed) => {
        pageLoadReads.push(holdStatusRead(installed));
        finishJoining = joiningWorkspace(installed);
      },
    );
    const [pageLoadRead] = pageLoadReads;
    if (pageLoadRead === undefined) throw new Error('the page-load status read was not held');
    await shownAt('/acme');
    await pageLoadRead.reached;
    await waitFor(() => expect(listAnswers()).toBe(1), { timeout: OUTCOME_WITHIN_MS });
    expect(statusReads(fake)).toBe(1);

    finishJoining();
    await waitFor(() => expect(home().getByRole('link', { name: HANDBOOK.name })).toBeTruthy(), {
      timeout: OUTCOME_WITHIN_MS,
    });
    expect(listReads(fake)).toBe(2);
    expect(listAnswers()).toBe(1);
    expect(statusReads(fake)).toBe(1);
    fake.failedCreations.set(SAVED.brainId, failedSetup());
    pageLoadRead.release();

    await expectWritingOfferedBack(fake, refusedReads);
  });
});
