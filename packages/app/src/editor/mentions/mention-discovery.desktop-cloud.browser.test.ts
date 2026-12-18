import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { MutationObserver } from '@tanstack/react-query';
import { afterEach, expect, test } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getShownBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  type BrainActionDefinition,
  brainActionOptions,
  brainMemberRemoval,
  brainMembersAddition,
} from '@/lib/data/brain-actions';
import { brainMemberPage, type ListedPerson } from '@/lib/data/brain-member-page.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { memberRemoval, workspaceActionOptions } from '@/lib/data/workspace-actions';
import { connectPublicApi } from '@/lib/public-api-client';
import { __resetMentionDirectoryForTests, loadMentionPeople } from './mention-discovery';

const ada = {
  userId: 'usr_3hq8vn2wt6pd',
  displayName: 'Ada',
  email: 'ada@example.com',
  mentionToken: '<@usr_3hq8vn2wt6pd>',
};

const shelby = {
  userId: 'usr_7km2xp9qa4ls',
  displayName: 'Shelby',
  email: 'shelby@example.com',
  mentionToken: '<@usr_7km2xp9qa4ls>',
};

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const SERVER = issued(parseCloudServer('https://ok.example.com'));
const BRAIN_ID = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));

afterEach(() => {
  queryClient.clear();
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  localStorage.clear();
});

function showBrain() {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: SERVER, accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
    },
    name: 'Notes',
  });
  setCommentsAvailable(true);
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'ada',
    display_name: 'ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-10-01T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

async function brainAction<TInput, TResult>(
  definition: BrainActionDefinition<TInput, TResult>,
): Promise<MutationObserver<TResult | undefined, Error, TInput>> {
  const accountApi = issued(await connectPublicApi({ validation: 'full' }));
  return new MutationObserver(
    queryClient,
    brainActionOptions({ accountApi, brainApi: () => accountApi }, definition, {
      layer: 'project',
      accountId: 'ada',
      workspaceId: 'workspace',
      brainId: BRAIN_ID,
      brainPath: '/notes',
    }),
  );
}

function openCloudBrain() {
  localStorage.clear();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { config: { cloudServer: SERVER } },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  showBrain();
  return endpoint;
}

test('a desktop window showing a Cloud brain persists people under the brain and its account', async () => {
  const endpoint = openCloudBrain();
  endpoint.answerCloud('brains.members.list', () => brainMemberPage([shelby]));

  const key = `ok@https%3A%2F%2Fok.example.com/a/ada/b/${BRAIN_ID}:cache-v1:mention-people:4`;
  expect(await loadMentionPeople()).toEqual([shelby]);
  expect(JSON.parse(localStorage.getItem(key) ?? 'null')).toMatchObject({
    value: {
      candidates: [shelby],
      people: [{ userId: shelby.userId, displayName: shelby.displayName, removed: false }],
    },
  });
});

test('a person added to the brain in Settings is offered for mentions without waiting', async () => {
  const endpoint = openCloudBrain();
  const roster: ListedPerson[] = [ada];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('brains.members.add', () => {
    roster.push(shelby);
    return { items: brainMemberPage([shelby]).items };
  });
  expect(await loadMentionPeople()).toEqual([ada]);

  const addition = await brainAction(brainMembersAddition);
  await addition.mutate([{ userId: shelby.userId, role: 'editor' }]);

  expect(await loadMentionPeople()).toEqual([ada, shelby]);
});

test('a people read already loading when someone is added does not keep them out of mentions', async () => {
  const endpoint = openCloudBrain();
  const roster: ListedPerson[] = [ada];
  let readsAnswered = 0;
  const firstReadSent = Promise.withResolvers<void>();
  const firstReadReleased = Promise.withResolvers<void>();
  endpoint.answerCloud('brains.members.list', async () => {
    const answer = brainMemberPage(roster);
    readsAnswered += 1;
    if (readsAnswered === 1) {
      firstReadSent.resolve();
      await firstReadReleased.promise;
    }
    return answer;
  });
  endpoint.answerCloud('brains.members.add', () => {
    roster.push(shelby);
    return { items: brainMemberPage([shelby]).items };
  });
  const addition = await brainAction(brainMembersAddition);

  const loading = loadMentionPeople();
  await firstReadSent.promise;
  await addition.mutate([{ userId: shelby.userId, role: 'editor' }]);
  firstReadReleased.resolve();
  expect(await loading).toEqual([ada]);

  await expect.poll(() => loadMentionPeople(), { timeout: 5_000 }).toEqual([ada, shelby]);
});

test('a person removed from the brain in Settings is no longer offered for mentions', async () => {
  const endpoint = openCloudBrain();
  let roster: ListedPerson[] = [ada, shelby];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('brains.members.remove', () => {
    roster = [ada];
    return issued(brainMemberPage([shelby]).items[0]);
  });
  expect(await loadMentionPeople()).toEqual([ada, shelby]);

  const removal = await brainAction(brainMemberRemoval);
  await removal.mutate({ userId: shelby.userId, memberEtag: '"role-1"' });

  expect(await loadMentionPeople()).toEqual([ada]);
});

test('a person removed in Workspace settings is no longer offered for mentions in the brain', async () => {
  const endpoint = openCloudBrain();
  let roster: ListedPerson[] = [ada, shelby];
  endpoint.answerCloud('brains.members.list', () => brainMemberPage(roster));
  endpoint.answerCloud('workspaces.members.remove', () => {
    roster = [ada];
    return {
      user: { id: shelby.userId, name: shelby.displayName, email: shelby.email, image: null },
      role: 'member',
      status: 'removed',
      removedAt: '2026-12-01T00:00:00.000Z',
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-12-01T00:00:00.000Z',
      capabilities: {
        changeRole: { allowed: true, reasons: [], assignableRoles: ['owner', 'admin', 'member'] },
        remove: { allowed: true, reasons: [] },
      },
      takenOverBrains: [],
    };
  });
  expect(await loadMentionPeople()).toEqual([ada, shelby]);

  const accountApi = issued(await connectPublicApi({ validation: 'full' }));
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  expect(getShownBrain()).toBeNull();
  const removal = new MutationObserver(
    queryClient,
    workspaceActionOptions({ accountApi, brainApi: () => accountApi }, memberRemoval, {
      layer: 'workspace',
      accountId: 'ada',
      workspaceId: 'workspace',
    }),
  );
  await removal.mutate({ userId: shelby.userId, name: shelby.displayName });

  showBrain();
  expect(await loadMentionPeople()).toEqual([ada]);
});
