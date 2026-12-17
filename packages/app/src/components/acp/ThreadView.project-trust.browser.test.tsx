import type { ThreadEvent, ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { I18nProvider } from '@lingui/react';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { i18n } from '@/lib/i18n';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { ThreadView } from './ThreadView';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));

class Socket {
  static OPEN = 1;
  readyState = 1;
  send(): void {}
  close(): void {
    this.readyState = 3;
  }
}

afterEach(() => {
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const THREAD_ID = 'trust-thread';
const BRAIN_ID = 'brain-1';

const request: ThreadEvent = {
  kind: 'project_trust_consent_request',
  requestId: 'trust-1',
  agentName: 'Claude Code',
  brainId: BRAIN_ID,
  brainName: 'Team notes',
  found: ['.mcp.json', '.claude/skills/deploy/SKILL.md'],
  complete: true,
  ts: 1,
};

function mountThread(events: ThreadEvent[]) {
  vi.stubGlobal('WebSocket', Socket);
  const info: ThreadInfo = {
    threadId: THREAD_ID,
    agent: { id: 'claude-acp', source: 'registry', name: 'Claude Code' },
    title: 'Chat',
    status: 'installing',
    createdAt: 1,
    lastActivityAt: 1,
    lastSeq: events.length - 1,
    modes: null,
    configOptions: null,
    archived: false,
  };
  const client = getAgentThreadClient();
  client.setUrl('ws://trust/collab/thread');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  client.receiveServerFrame(
    JSON.stringify({ op: 'subscribed', threadId: THREAD_ID, fromSeq: 0, info }),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'events', threadId: THREAD_ID, fromSeq: 0, events }),
  );
  const respond = vi.spyOn(client, 'respondProjectTrustConsent');
  const device = createDeviceSettingsFixture();
  return {
    device,
    respond,
    show: () =>
      render(
        <I18nProvider i18n={i18n}>
          <device.Wrapper>
            <TooltipProvider>
              <div className="h-[40rem] w-[40rem]">
                <ThreadView info={info} />
              </div>
            </TooltipProvider>
          </device.Wrapper>
        </I18nProvider>,
      ),
  };
}

async function savedAnswers(device: ReturnType<typeof createDeviceSettingsFixture>) {
  return (await device.settings.get(undefined)).settings['agents.trustedBrains']?.value;
}

test('the first chat asks, then saves the answer for this brain on this computer', async () => {
  const { device, respond, show } = mountThread([request]);
  show();
  expect(await screen.findByText('.claude/skills/deploy/SKILL.md')).toBeVisible();
  await userEvent.click(screen.getByTestId('agent-thread-project-trust-decline'));
  expect(respond).toHaveBeenCalledWith(THREAD_ID, 'trust-1', { kind: 'declined' });
  await waitFor(async () => expect(await savedAnswers(device)).toEqual({ [BRAIN_ID]: 'declined' }));
});

test('a brain answered before is answered again without asking', async () => {
  const { device, respond, show } = mountThread([request]);
  await device.settings.update({ set: { 'agents.trustedBrains': { [BRAIN_ID]: 'trusted' } } });
  show();
  await waitFor(() =>
    expect(respond).toHaveBeenCalledWith(THREAD_ID, 'trust-1', { kind: 'granted' }),
  );
  expect(respond).toHaveBeenCalledTimes(1);
  expect(screen.queryByTestId('agent-thread-project-trust-allow')).toBeNull();
});

test('the answer reads back in the chat once it is in', async () => {
  const { show } = mountThread([
    request,
    { kind: 'project_trust_consent_resolved', requestId: 'trust-1', decision: 'declined', ts: 2 },
  ]);
  show();
  expect(await screen.findByTestId('agent-thread-project-trust')).toHaveTextContent(
    'This chat runs without the hooks, MCP servers and settings in Team notes.',
  );
});

test('a saved decline reads back as the earlier choice', async () => {
  const { show } = mountThread([
    request,
    {
      kind: 'project_trust_consent_resolved',
      requestId: 'trust-1',
      decision: 'declined',
      saved: true,
      ts: 2,
    },
  ]);
  show();
  expect((await screen.findByTestId('agent-thread-project-trust')).textContent).toContain(
    'You chose not to run the hooks, MCP servers and settings in Team notes on this computer',
  );
});

test('a folder that could not be checked fully asks without listing a made-up file', async () => {
  const { show } = mountThread([{ ...request, found: [], complete: false }]);
  show();
  expect((await screen.findByTestId('agent-thread-project-trust')).textContent).toContain(
    'too large or unreadable to check fully',
  );
  expect(screen.queryByRole('listitem')).toBeNull();
});
