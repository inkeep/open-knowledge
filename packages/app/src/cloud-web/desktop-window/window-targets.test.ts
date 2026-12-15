import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  brainKey,
  homeKey,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { WindowTarget } from '@inkeep/openknowledge-core/shell-bridge';
import { createMemoryHistory } from '@tanstack/react-router';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { subscribeToOpenAgentChatRequests } from '@/comments/open-agent-chat';
import { pendingReceiveNavStore } from '@/lib/share/pending-receive-nav-store';
import type { ShellRouter } from '../router';
import { goToWindowTarget, openStartTarget } from './window-targets';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const LOCAL_BRAIN = { host: 'device', brainId: BRAIN_ID } as const;
const CLOUD_BRAIN_ID = issued(parseCloudBrainId('0195ca00-0000-7000-8000-000000000001'));
const CLOUD_BRAIN = {
  host: 'cloud',
  server: issued(parseCloudServer('https://cloud.example')),
  brainId: CLOUD_BRAIN_ID,
} as const;

function desktopWindowWithStartTarget(takeStartTarget: () => Promise<WindowTarget | null>) {
  const landing = { takeStartTarget: vi.fn(takeStartTarget), onTarget: () => () => {} };
  vi.stubGlobal(
    'window',
    Object.assign(new EventTarget(), {
      okDesktop: { landing },
      location: { hash: '', pathname: '/', search: '' },
    }),
  );
  return landing;
}

async function startAt(target: WindowTarget | null) {
  desktopWindowWithStartTarget(async () => target);
  const history = createMemoryHistory({ initialEntries: ['/'] });
  await openStartTarget('main', history);
  return history.location;
}

afterEach(() => {
  pendingReceiveNavStore.dispose();
  vi.unstubAllGlobals();
});

describe("a desktop window's start target", () => {
  test('a local brain target starts the window at that brain', async () => {
    const location = await startAt({ kind: 'brain', brain: LOCAL_BRAIN });

    expect(location.pathname).toBe(`/this-device/${BRAIN_ID}/`);
    expect(location.hash).toBe('');
  });

  test('a document in a local brain starts at the document and arms the shared-file miss guard', async () => {
    const location = await startAt({
      kind: 'brain',
      brain: LOCAL_BRAIN,
      destination: { kind: 'doc', path: storedDocumentPath('notes/./plans/q4 review.md') },
    });

    expect(location.pathname).toBe(`/this-device/${BRAIN_ID}/`);
    expect(location.hash).toBe('#/notes/plans/q4%20review.md');
    expect(pendingReceiveNavStore.getSnapshot()).toEqual({
      kind: 'doc',
      path: 'notes/plans/q4 review.md',
    });
  });

  test('a folder in a local brain starts at the folder and arms the miss guard for a folder', async () => {
    const location = await startAt({
      kind: 'brain',
      brain: LOCAL_BRAIN,
      destination: { kind: 'folder', folder: 'notes/plans' },
    });

    expect(location.hash).toBe('#/notes/plans/');
    expect(pendingReceiveNavStore.getSnapshot()).toEqual({ kind: 'folder', path: 'notes/plans' });
  });

  test('a thread starts at the thread', async () => {
    const location = await startAt({
      kind: 'brain',
      brain: LOCAL_BRAIN,
      destination: { kind: 'thread', thread: 'thr_1' },
    });

    expect(location.hash).toBe('#/?thread=thr_1');
    expect(pendingReceiveNavStore.getSnapshot()).toBeNull();
  });

  test('an agent session is asked for once the window starts at its brain', async () => {
    const location = await startAt({
      kind: 'brain',
      brain: LOCAL_BRAIN,
      destination: { kind: 'agent-session', agentSession: 'chat-7' },
    });
    const opened: string[] = [];
    const stop = subscribeToOpenAgentChatRequests(
      (chatId) => opened.push(chatId),
      brainKey(LOCAL_BRAIN),
    );
    stop();

    expect(location.pathname).toBe(`/this-device/${BRAIN_ID}/`);
    expect(opened).toEqual(['chat-7']);
  });

  test('a Cloud brain target starts the window at that brain by its identity, before anything is read', async () => {
    const destination = { kind: 'doc', path: storedDocumentPath('plans/q4 review.mdx') } as const;
    const location = await startAt({ kind: 'brain', brain: CLOUD_BRAIN, destination });
    const search = new URLSearchParams(location.search);

    expect(location.pathname).toBe(`/cloud_brain/${CLOUD_BRAIN_ID}`);
    expect(search.get('server')).toBe('https://cloud.example');
    expect(JSON.parse(search.get('destination') ?? 'null')).toEqual(destination);
  });

  test("a brain page's web address starts the window at that page, before anything is read", async () => {
    const path = '/acme/team-plans/~/plans/q4%20review?thread=thr_1#goals';
    const location = await startAt({ kind: 'cloud-page', server: CLOUD_BRAIN.server, path });
    const search = new URLSearchParams(location.search);

    expect(location.pathname).toBe('/cloud_page');
    expect(search.get('server')).toBe('https://cloud.example');
    expect(search.get('path')).toBe(path);
  });

  test("This Mac's Home target carries its arrival in navigation state", async () => {
    const arrival = { kind: 'folder-not-a-brain', folder: '/Users/someone/x' } as const;
    const location = await startAt({ kind: 'this-mac-home', arrival });

    expect(location.pathname).toBe('/this-device');
    expect(location.state.thisMacArrival).toEqual(arrival);
  });

  test("a home target on this computer starts at This Mac's Home with no arrival", async () => {
    const location = await startAt({ kind: 'home', place: { host: 'device' } });

    expect(location.pathname).toBe('/this-device');
    expect(location.state.thisMacArrival).toBeUndefined();
  });

  test('an agent session on a Home is asked for once the window starts at that Home', async () => {
    const location = await startAt({
      kind: 'home',
      place: { host: 'device' },
      destination: { kind: 'agent-session', agentSession: 'chat-9' },
    });
    const opened: string[] = [];
    const stop = subscribeToOpenAgentChatRequests(
      (chatId) => opened.push(chatId),
      homeKey({ host: 'device' }),
    );
    stop();

    expect(location.pathname).toBe('/this-device');
    expect(opened).toEqual(['chat-9']);
  });

  test('with no start target the window stays at the root for the doorway', async () => {
    const location = await startAt(null);

    expect(location.pathname).toBe('/');
  });

  test('a start target that cannot be taken leaves the window at the root for the doorway', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    desktopWindowWithStartTarget(() => Promise.reject(new Error('main is not ready')));
    const history = createMemoryHistory({ initialEntries: ['/'] });

    await openStartTarget('main', history);

    expect(history.location.pathname).toBe('/');
  });
});

describe('a target handed to a window that is already open', () => {
  test('an agent session on a Home is asked for once the window is at that Home', async () => {
    const visited: unknown[] = [];
    const router = {
      navigate: async (to: unknown) => {
        visited.push(to);
      },
    } as unknown as ShellRouter;
    const workspace = {
      host: 'cloud',
      account: { server: CLOUD_BRAIN.server, accountId: 'acct-1' },
      workspaceId: 'ws-1',
    } as const;

    await goToWindowTarget(router, {
      kind: 'home',
      place: workspace,
      destination: { kind: 'agent-session', agentSession: 'chat-3' },
    });
    const opened: string[] = [];
    const stop = subscribeToOpenAgentChatRequests(
      (chatId) => opened.push(chatId),
      homeKey(workspace),
    );
    stop();

    expect(visited).toHaveLength(1);
    expect(opened).toEqual(['chat-3']);
  });

  test('an agent session on another Home opens on that Home, not on the Home the window is leaving', async () => {
    const router = { navigate: async () => {} } as unknown as ShellRouter;
    const workspace = {
      host: 'cloud',
      account: { server: CLOUD_BRAIN.server, accountId: 'acct-1' },
      workspaceId: 'ws-1',
    } as const;
    const leaving: string[] = [];
    onTestFinished(
      subscribeToOpenAgentChatRequests(
        (chatId) => leaving.push(chatId),
        homeKey({ host: 'device' }),
      ),
    );

    await goToWindowTarget(router, {
      kind: 'home',
      place: workspace,
      destination: { kind: 'agent-session', agentSession: 'chat-4' },
    });
    const arriving: string[] = [];
    onTestFinished(
      subscribeToOpenAgentChatRequests((chatId) => arriving.push(chatId), homeKey(workspace)),
    );

    expect(leaving).toEqual([]);
    expect(arriving).toEqual(['chat-4']);
  });
});
