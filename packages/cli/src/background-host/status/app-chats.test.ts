import type { AppChat } from '@inkeep/openknowledge-core/server';
import { expect, test } from 'vitest';
import { type AppChatsCloud, createAppChats } from './app-chats.ts';

const chat = (threadId: string, overrides: Partial<AppChat> = {}): AppChat => ({
  threadId,
  title: `Chat ${threadId}`,
  agentId: 'claude-code',
  agentName: 'Claude',
  brain: { kind: 'folder', projectId: 'local-notes' },
  state: 'ready',
  lastActivityAt: 1_000,
  ...overrides,
});

const signedIn = { signedOut: false, listed: null, account: null };
const cloudBrain = { kind: 'cloud', brainId: '7c2e5a10-3b4d-4e6f-8a9b-0c1d2e3f4a5b' } as const;

test('a reported chat becomes an in-app menu row for its thread and brain', () => {
  const chats = createAppChats();
  chats.report(1, [
    chat('t-1', { title: 'Plan the launch', state: 'working', lastActivityAt: 5 }),
    chat('t-2', {
      title: '  ',
      agentId: 'codex',
      agentName: 'Codex',
      brain: { kind: 'cloud', brainId: '7c2e5a10-3b4d-4e6f-8a9b-0c1d2e3f4a5b' },
      state: 'needs-you',
      lastActivityAt: 9,
    }),
  ]);
  expect(chats.agents(signedIn)).toEqual([
    {
      id: 'chat:t-2',
      name: 'Codex',
      clientName: 'codex',
      lastSeen: 9,
      chatState: 'needs-you',
      cwd: null,
      pid: null,
      inApp: true,
      threadId: 't-2',
      projectSelector: null,
      projectId: '7c2e5a10-3b4d-4e6f-8a9b-0c1d2e3f4a5b',
    },
    {
      id: 'chat:t-1',
      name: 'Plan the launch',
      clientName: 'claude-code',
      lastSeen: 5,
      chatState: 'working',
      cwd: null,
      pid: null,
      inApp: true,
      threadId: 't-1',
      projectSelector: null,
      projectId: 'local-notes',
    },
  ]);
});

test('a new report from a connection replaces its last one', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-1'), chat('t-2')]);
  chats.report(1, [chat('t-2', { state: 'working' })]);
  expect(chats.agents(signedIn).map((agent) => [agent.threadId, agent.chatState])).toEqual([
    ['t-2', 'working'],
  ]);
});

test('a thread reported more than once is one row', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-1'), chat('t-1', { title: 'Renamed' })]);
  chats.report(2, [chat('t-1', { title: 'Renamed' })]);
  expect(chats.agents(signedIn).map((agent) => agent.name)).toEqual(['Renamed']);
});

test('a closed connection takes its chats with it and says whether it had any', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-1')]);
  chats.report(2, [chat('t-2')]);
  expect(chats.drop(1)).toBe(true);
  expect(chats.agents(signedIn).map((agent) => agent.threadId)).toEqual(['t-2']);
  expect(chats.drop(1)).toBe(false);
  expect(chats.drop(3)).toBe(false);
});

test('signing out of Cloud hides a Cloud chat and keeps a folder chat', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-cloud', { brain: cloudBrain }), chat('t-folder')]);
  expect(chats.agents({ signedOut: true, listed: null }).map((agent) => agent.threadId)).toEqual([
    't-folder',
  ]);
});

test('a reached Cloud list without the chat brain hides the chat', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-cloud', { brain: cloudBrain }), chat('t-folder')]);
  expect(
    chats
      .agents({ signedOut: false, listed: new Set(['another-account-brain']) })
      .map((agent) => agent.threadId),
  ).toEqual(['t-folder']);
  expect(
    chats
      .agents({ signedOut: false, listed: new Set([cloudBrain.brainId]) })
      .map((agent) => agent.threadId)
      .sort(),
  ).toEqual(['t-cloud', 't-folder']);
});

test('an unreached Cloud list keeps a Cloud chat', () => {
  const chats = createAppChats();
  chats.report(1, [chat('t-cloud', { brain: cloudBrain })]);
  expect(chats.agents(signedIn).map((agent) => agent.threadId)).toEqual(['t-cloud']);
});

const thisMacHome = { kind: 'home', place: { host: 'device' } } as const;
const server = 'https://app.example';
const workspaceHome = (accountId: string, workspaceId: string) =>
  ({
    kind: 'home',
    place: { host: 'cloud', account: { server, accountId }, workspaceId },
  }) as const;

async function chatRows(chats: ReturnType<typeof createAppChats>, cloud: AppChatsCloud) {
  const { buildMenuModel, menuView } = await import('@inkeep/openknowledge-core/server');
  const model = buildMenuModel({
    product: 'OpenKnowledge Cloud',
    activity: { agents: () => chats.agents(cloud), lastTouched: () => null },
    local: [],
    cloud: { reach: 'online', origin: server, projects: [] },
    folders: new Map(),
  });
  return menuView(model, { home: '/h', now: 2_000, platform: 'darwin', scheme: 'okc' }).agents.map(
    ({ name, projectName: brainName, place, folder, link }) => ({
      name,
      projectName: brainName,
      place,
      folder,
      link,
    }),
  );
}

test('a Home chat row names Home and its place, the workspace name when known, and opens its thread on that Home', async () => {
  const chats = createAppChats();
  chats.report(1, [
    chat('t-mac', { title: 'Plan the week', brain: thisMacHome, lastActivityAt: 9 }),
    chat('t-ws', {
      title: 'Draft the brief',
      brain: { ...workspaceHome('acct-1', 'ws-1'), name: 'Acme' },
      lastActivityAt: 5,
    }),
    chat('t-ws2', {
      title: 'Sketch ideas',
      brain: workspaceHome('acct-1', 'ws-2'),
      lastActivityAt: 3,
    }),
  ]);
  expect(
    await chatRows(chats, {
      signedOut: false,
      listed: null,
      account: { server, accountId: 'acct-1' },
    }),
  ).toEqual([
    {
      name: 'Plan the week',
      projectName: 'Home',
      place: 'This Mac',
      folder: 'Home',
      link: 'okc://open?home=this-computer&thread=t-mac',
    },
    {
      name: 'Draft the brief',
      projectName: 'Home',
      place: 'Acme',
      folder: 'Home',
      link: 'okc://open?home=https%253A%252F%252Fapp.example%2Fa%2Facct-1%2Fw%2Fws-1&thread=t-ws',
    },
    {
      name: 'Sketch ideas',
      projectName: 'Home',
      place: 'Cloud',
      folder: 'Home',
      link: 'okc://open?home=https%253A%252F%252Fapp.example%2Fa%2Facct-1%2Fw%2Fws-2&thread=t-ws2',
    },
  ]);
});

test('a Cloud workspace Home chat is listed only for its signed-in account; a This Mac Home chat stays signed out', () => {
  const chats = createAppChats();
  chats.report(1, [
    chat('t-mac', { brain: thisMacHome, lastActivityAt: 9 }),
    chat('t-ws', { brain: workspaceHome('acct-1', 'ws-1'), lastActivityAt: 5 }),
  ]);
  const threads = (cloud: AppChatsCloud) => chats.agents(cloud).map((agent) => agent.threadId);
  expect(threads({ signedOut: true, listed: null, account: null })).toEqual(['t-mac']);
  expect(
    threads({ signedOut: false, listed: null, account: { server, accountId: 'acct-2' } }),
  ).toEqual(['t-mac']);
  expect(
    threads({
      signedOut: false,
      listed: null,
      account: { server: 'https://other.example', accountId: 'acct-1' },
    }),
  ).toEqual(['t-mac']);
  expect(
    threads({ signedOut: false, listed: null, account: { server, accountId: 'acct-1' } }),
  ).toEqual(['t-mac', 't-ws']);
});
