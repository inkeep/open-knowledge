import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { setCommentsAvailable } from '@/comments/provider';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
} from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { summaryOnDemand } from './page-summary-loader';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const WORKSPACE = 'wsp_9z8y';
const BRAIN = issued(parseCloudBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301'));
const jane = 'usr_janedoe00001';

afterEach(() => {
  vi.unstubAllGlobals();
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
});

test('on a Cloud brain, a page summary names someone outside the members list from the workspace member read', async () => {
  const meta = markPageAsCloudWeb();
  onTestFinished(() => {
    meta.remove();
    switchBrainScope({ brainPath: null });
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(window.location.origin)), accountId: 'ada' },
      workspaceId: WORKSPACE,
      brainId: BRAIN,
    },
    name: 'Cloud notes',
  });
  setBrowserBrainId(BRAIN);
  setCommentsAvailable(true);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const { pathname } = new URL(String(input instanceof Request ? input.url : input));
      if (pathname.endsWith('/members')) return Response.json(brainMemberPage([]));
      if (pathname === `/v1/workspaces/${WORKSPACE}/members/${jane}`)
        return Response.json({
          userId: jane,
          name: 'Jane Doe',
          image: null,
          email: 'jane@example.com',
          role: 'member',
          status: 'active',
          removedAt: null,
          createdAt: '2026-09-01T00:00:00.000Z',
          updatedAt: '2026-09-01T00:00:00.000Z',
          capabilities: {
            changeRole: { allowed: false, reasons: ['insufficient_role'], assignableRoles: [] },
            remove: { allowed: false, reasons: ['insufficient_role'] },
          },
        });
      throw new Error(`unexpected request to ${pathname}`);
    }),
  );
  await loadMentionPeople();
  const document = new Y.Doc();
  document
    .getText('source')
    .insert(0, `---\ntitle: Roadmap\ndescription: Ask <@${jane}> about the plan.\n---\n\nBody.\n`);
  const socket = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1/collab',
    autoConnect: false,
  });
  onTestFinished(() => socket.destroy());
  const provider = new HocuspocusProvider({
    name: 'notes/roadmap',
    document,
    websocketProvider: socket,
  });
  onTestFinished(() => provider.destroy());

  expect(
    await summaryOnDemand(provider, null, 'notes/roadmap', 'Untitled', () => 'Unknown user'),
  ).toEqual({ title: 'Roadmap', description: 'Ask Jane Doe about the plan.' });
});
