import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  cloudBrainAnswer,
  cloudWorkspaceListAnswer,
} from '@/lib/data/clients/cloud-answers.test-helper';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { installDesktopBridgeStandIn } from '@/lib/desktop-bridge-stand-in.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const fixture = vi.hoisted(() => ({ threads: [] as CommentThread[] }));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  listCommentThreads: async () => ({ ok: true, value: fixture.threads }),
}));

import { TooltipProvider } from '@/components/ui/tooltip';
import { documentThread } from './cached-comments.test-helper';
import { V1CommentsPanel } from './V1CommentsPanel';

const BRAIN_ID = '11111111-1111-4111-8111-111111111111';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1et063';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
});

test('Copy link on a reply in the desktop app copies its web address, also after the first try failed', async () => {
  const server = parseCloudServer('https://cloud.example.com');
  const brainId = parseCloudBrainId(BRAIN_ID);
  if (server === undefined || brainId === undefined) throw new Error('the fixture was refused');
  installDesktopBridgeStandIn({ windowKind: 'main' });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: server,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => {} },
    }),
  );
  endpoint.answerCloud('brains.get', () =>
    Response.json(cloudBrainAnswer({ brainId: BRAIN_ID, workspaceId: 'workspace', alias: 'docs' })),
  );
  endpoint.answerCloud('workspaces.list', () => Response.json({}, { status: 404 }));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Docs',
  });
  const copied = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
  const thread = documentThread(DOC_ID, 'thread-1', 'Which date?');
  fixture.threads = [
    {
      ...thread,
      messages: [
        ...thread.messages,
        { ...thread.messages[0], id: 'reply-1', body: 'Monday works' },
      ],
    },
  ];
  renderWithI18n(
    <TooltipProvider>
      <V1CommentsPanel docId={DOC_ID} documentPath="plan.md" editor={null} principalId="usr_ada" />
    </TooltipProvider>,
  );
  const copyLink = page
    .getByRole('listitem')
    .filter({ hasText: 'Monday works' })
    .getByRole('button', { name: 'Copy link' });

  await copyLink.click();
  await expect.element(page.getByRole('tooltip', { name: "Couldn't copy" })).toBeVisible();
  expect(copied).not.toHaveBeenCalled();

  endpoint.answerCloud('workspaces.list', () =>
    Response.json(cloudWorkspaceListAnswer([{ workspaceId: 'workspace', alias: 'acme' }])),
  );
  await copyLink.click();

  await vi.waitFor(() =>
    expect(copied).toHaveBeenCalledExactlyOnceWith(
      'https://cloud.example.com/acme/docs/?thread=thread-1&message=reply-1',
    ),
  );
});
