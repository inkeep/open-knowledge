import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { threadAgentSessionId } from '@inkeep/openknowledge-core/types/awareness';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, test, vi } from 'vitest';
import { usePrincipalReadiness } from '@/editor/principal-reader';
import type { ProviderPool } from '@/editor/provider-pool';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { useCollabUrl } from '@/lib/use-collab-url';
import { agentFlashFollowWriter } from './follow-target-store';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const CLOUD_SERVER = issued(parseCloudServer('https://cloud.example'));
const FIRST_FOLDER_SERVER = 'http://127.0.0.1:65332';
const SECOND_FOLDER_SERVER = 'http://127.0.0.1:65333';
const FIRST_FOLDER_BRAIN = '6a1f0b52-8d0e-4a51-9f39-1c2a6f3b7e01';
const SECOND_FOLDER_BRAIN = '0c7d9e41-2b6a-4f3e-8a15-5d4c3b2a1f02';

function folderPerson(id: string): Principal {
  return {
    id,
    display_name: id,
    display_email: '',
    displayName: id,
    displayEmail: '',
    source: 'synthesized',
    createdAt: '2026-09-21T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  };
}

function brainServer(): BrainServer {
  return {
    serverInstanceId: 'server-instance',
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
  };
}

type FolderHostAnswer = (url: URL) => Response | Promise<Response>;

function desktopWindowWithFolderHosts(hosts: Record<string, FolderHostAnswer>): void {
  Object.defineProperty(window, 'okDesktop', {
    value: { config: {}, shellWindow: {} },
    configurable: true,
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: async (url, init) => {
        const target = new URL(url);
        if (target.protocol !== 'http:') return endpoint.inputs.fetch(url, init);
        const answer = hosts[target.origin];
        return answer === undefined ? new Response(null, { status: 404 }) : answer(target);
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
}

function folderHost(person: () => Principal | Promise<Principal>): FolderHostAnswer {
  return async (url) => {
    if (/\/v1\/brains\/[^/]+\/bootstrap$/.test(url.pathname)) {
      const { id, displayName, displayEmail, source } = await person();
      return Response.json({
        collabUrl: null,
        previewUrl: null,
        port: 0,
        localIdentity: { id, displayName, displayEmail, source },
      });
    }
    if (url.pathname.endsWith('/server')) return Response.json(brainServer());
    return new Response(null, { status: 404 });
  };
}

function showFolderBrain(server: string, brainId: string): void {
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(brainId)) },
    server,
    name: 'folder notes',
    folder: '/tmp/folder-notes',
  });
}

function editorPool(): ProviderPool {
  return { setTabIdentity: vi.fn<ProviderPool['setTabIdentity']>() } as unknown as ProviderPool;
}

function chatWriteThroughInAppMcp(thread: string, principalId: string) {
  return { agentId: `mcp-${thread}`, threadId: thread, principalId };
}

function startDesktopFolderPage() {
  const editor = editorPool();
  return renderHook(() => {
    useCollabUrl();
    return usePrincipalReadiness(editor, undefined);
  });
}

beforeAll(async () => {
  await import('@inkeep/openknowledge-core/public-api');
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
  vi.restoreAllMocks();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
});

test("a folder chat's own edits are followed on a desktop page once its folder brain opens", async () => {
  desktopWindowWithFolderHosts({
    [FIRST_FOLDER_SERVER]: folderHost(() => folderPerson('folder-person-a')),
  });
  showFolderBrain(FIRST_FOLDER_SERVER, FIRST_FOLDER_BRAIN);
  const thread = 'thread-on-desktop';

  const page = startDesktopFolderPage();

  await waitFor(() =>
    expect(page.result.current.state).toEqual({
      kind: 'known',
      principal: expect.objectContaining({ id: 'folder-person-a' }),
    }),
  );
  await waitFor(() =>
    expect(agentFlashFollowWriter(chatWriteThroughInAppMcp(thread, 'folder-person-a'))).toBe(
      threadAgentSessionId(thread),
    ),
  );
});

test("after switching folder brains on desktop, Follow counts only the new brain's own chat edits", async () => {
  const secondPerson = Promise.withResolvers<Principal>();
  desktopWindowWithFolderHosts({
    [FIRST_FOLDER_SERVER]: folderHost(() => folderPerson('folder-person-a')),
    [SECOND_FOLDER_SERVER]: folderHost(() => secondPerson.promise),
  });
  showFolderBrain(FIRST_FOLDER_SERVER, FIRST_FOLDER_BRAIN);
  const thread = 'thread-across-brains';
  const firstPage = startDesktopFolderPage();
  await waitFor(() =>
    expect(agentFlashFollowWriter(chatWriteThroughInAppMcp(thread, 'folder-person-a'))).toBe(
      threadAgentSessionId(thread),
    ),
  );

  firstPage.unmount();
  act(() => {
    switchBrainScope({ brainPath: null });
    showFolderBrain(SECOND_FOLDER_SERVER, SECOND_FOLDER_BRAIN);
  });
  const page = startDesktopFolderPage();

  const earlierBrainClaim = chatWriteThroughInAppMcp(thread, 'folder-person-a');
  expect(agentFlashFollowWriter(earlierBrainClaim)).toBe(earlierBrainClaim.agentId);

  await act(async () => secondPerson.resolve(folderPerson('folder-person-b')));
  await waitFor(() =>
    expect(page.result.current.state).toEqual({
      kind: 'known',
      principal: expect.objectContaining({ id: 'folder-person-b' }),
    }),
  );
  await waitFor(() =>
    expect(agentFlashFollowWriter(chatWriteThroughInAppMcp(thread, 'folder-person-b'))).toBe(
      threadAgentSessionId(thread),
    ),
  );
  expect(agentFlashFollowWriter(earlierBrainClaim)).toBe(earlierBrainClaim.agentId);
});
