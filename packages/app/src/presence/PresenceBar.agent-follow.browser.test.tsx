import type { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { Textarea } from '@/components/ui/textarea';
import { TooltipProvider } from '@/components/ui/tooltip';
import { currentRoute, replaceRoute } from '@/lib/app-route';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { hashFromDocPath, hashFromStudioDocName } from '@/lib/doc-hash';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AgentFollowHost } from './AgentFollowHost';
import { FollowFrame } from './FollowFrame';
import {
  agentFlashFollowWriter,
  followAgentEdit,
  mayFollowAgentEdit,
  registerChatDrivenFollow,
  releaseAgentFollow,
  requestAgentFollow,
} from './follow-target-store';
import { PresenceBar } from './PresenceBar';
import type { AgentParticipant, HumanParticipant } from './participant-model';
import { FOLLOW_CONNECTION_GRACE_MS } from './use-collaborator-follow';

const context = vi.hoisted(() => ({
  systemProvider: null as unknown,
  activeDocName: 'notes' as string | null,
  opened: [] as string[],
  onOpen: vi.fn(),
  previewTabsEnabled: true,
}));

vi.mock('@/settings/root/use-setting', () => ({
  useSettingValue: () => context.previewTabsEnabled,
}));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: context.activeDocName,
    systemProvider: context.systemProvider,
    openDocument: (doc: string, options?: { disposition?: string }) => {
      context.onOpen(doc, options);
      context.opened.push(doc);
    },
    readOnlyDocument: undefined,
  }),
}));

const AGENT_ID = 'agent-acp-thread-1';
const MCP_DOOR_KEY = `agent-mcp-${'thread-1'}`;
const FOLLOWER = 'principal-follower';
const documents: Y.Doc[] = [];
let awareness: Awareness;

function presence(currentDoc: string): AgentPresenceEntry {
  const now = Date.now();
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc,
    mode: 'writing',
    ts: now,
    docTs: now,
  };
}

function chatEditThroughItsMcpConnection(): string {
  setBrowserBrainId('brain-agent-follow');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', FOLLOWER));
  return agentFlashFollowWriter({
    agentId: MCP_DOOR_KEY,
    threadId: 'thread-1',
    principalId: FOLLOWER,
  });
}

function agentWritingIn(currentDoc: string): AgentParticipant {
  return { kind: 'agent', agentId: AGENT_ID, presence: presence(currentDoc) };
}

const lead: HumanParticipant = {
  kind: 'human',
  clientId: 10,
  user: {
    type: 'human',
    name: 'Lead Person',
    color: '#2563eb',
    tabId: 'tab-lead',
    principalId: 'principal-lead',
  },
  tabCount: 1,
  currentDoc: 'notes',
  lastActiveAt: 100,
};

beforeEach(() => {
  setBrainRuntime(true);
  const document = new Y.Doc();
  documents.push(document);
  awareness = new Awareness(document);
  context.systemProvider = {
    document,
    awareness,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
  context.activeDocName = 'notes';
  context.opened = [];
  context.onOpen.mockClear();
  context.previewTabsEnabled = true;
});

afterEach(() => {
  cleanup();
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  for (const document of documents) document.destroy();
  documents.length = 0;
  context.systemProvider = null;
});

function presenceView(
  participants: Array<AgentParticipant | HumanParticipant>,
  avatarsShown = true,
) {
  return (
    <TooltipProvider>
      <AgentFollowHost />
      {avatarsShown ? <PresenceBar current={participants} crossDoc={[]} /> : null}
      <div data-agent-thread-root="">
        <Textarea aria-label="Message" />
      </div>
      <p>Elsewhere on the page</p>
      <div className="relative h-40">
        <FollowFrame />
      </div>
    </TooltipProvider>
  );
}

function showPresence(
  participants: Array<AgentParticipant | HumanParticipant>,
): (avatarsShown?: boolean) => void {
  const view = renderWithI18n(presenceView(participants));
  return (avatarsShown = true) => view.rerender(presenceView(participants, avatarsShown));
}

async function clickOutsideTheChat(): Promise<void> {
  await userEvent.click(screen.getByText('Elsewhere on the page'));
}

function pill(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-follow-pill]');
}

test("clicking an agent's avatar starts and stops following it", async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));

  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  const avatar = document.querySelector<HTMLElement>('[data-presence-badge="agent"]');
  expect(avatar?.getAttribute('aria-pressed')).toBe('true');

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude', pressed: true }));

  await expect.poll(() => pill()).toBeNull();
  expect(avatar?.getAttribute('aria-pressed')).toBe('false');
});

test('while you follow an agent, each page it writes to opens', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();
  expect(context.opened).toEqual([]);

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });

  await expect.poll(() => context.opened).toEqual(['plans']);
});

test.each([
  { enabled: true, expected: 'preview' },
  { enabled: false, expected: 'permanent' },
])('a follow opens a $expected tab after the chat pane closes', async ({ enabled, expected }) => {
  const closeChat = registerChatDrivenFollow('thread-1');
  try {
    awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
    context.previewTabsEnabled = enabled;
    showPresence([agentWritingIn('notes')]);
    await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
    await expect.poll(() => pill()).not.toBeNull();
  } finally {
    closeChat();
  }
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
  expect(context.onOpen).toHaveBeenCalledWith('plans', { disposition: expected });
});

test('keeps following when a pending Studio address opens the same file in plain view', async () => {
  const originalUrl = window.location.href;
  const originalHistoryState: unknown = window.history.state;
  const originalBrainScope = getBrainScope();
  onTestFinished(() => {
    window.history.replaceState(originalHistoryState, '', originalUrl);
    switchBrainScope(originalBrainScope);
  });

  const reference = '.claude/skills/triage/references/checklist';
  const studioRoute = hashFromStudioDocName(reference);
  replaceRoute(studioRoute);
  await expect.poll(currentRoute).toBe(studioRoute);
  context.activeDocName = null;
  const idlePresence = { ...presence('notes'), mode: 'idle' } satisfies AgentPresenceEntry;
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: idlePresence });
  const rerender = showPresence([{ kind: 'agent', agentId: AGENT_ID, presence: idlePresence }]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude', pressed: false }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');

  const plainRoute = hashFromDocPath(storedDocumentPath(`${reference}.md`));
  replaceRoute(plainRoute);
  await expect.poll(currentRoute).toBe(plainRoute);
  context.activeDocName = reference;
  rerender();
  expect(pill()?.textContent).toBe('Following Claude');

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
});

test('keeps following when a cold .mdx address opens its page after the follow starts', async () => {
  const originalUrl = window.location.href;
  const originalHistoryState: unknown = window.history.state;
  onTestFinished(() => {
    window.history.replaceState(originalHistoryState, '', originalUrl);
  });

  const requestedRoute = '#/notes/draft.mdx';
  replaceRoute(requestedRoute);
  await expect.poll(currentRoute).toBe(requestedRoute);
  context.activeDocName = null;
  const idlePresence = { ...presence('notes'), mode: 'idle' } satisfies AgentPresenceEntry;
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: idlePresence });
  const rerender = showPresence([{ kind: 'agent', agentId: AGENT_ID, presence: idlePresence }]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude', pressed: false }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');

  context.activeDocName = 'notes/draft';
  rerender();

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
});

test('typing in the agent chat keeps following the agent, and a key pressed anywhere else stops it', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  await userEvent.click(screen.getByRole('textbox', { name: 'Message' }));
  await userEvent.keyboard('next step');
  expect(pill()?.textContent).toBe('Following Claude');

  screen.getByRole('textbox', { name: 'Message' }).blur();
  await userEvent.keyboard('x');

  await expect.poll(() => pill()).toBeNull();
});

test('following a person stops following the agent', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');

  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));

  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');
  expect(
    document.querySelector('[data-presence-badge="agent"]')?.getAttribute('aria-pressed'),
  ).toBe('false');
});

test("sending a message in a chat follows that chat's agent even while you follow a person", async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');

  act(() => {
    requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' });
  });

  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  expect(
    document.querySelector('[data-presence-badge="agent"]')?.getAttribute('aria-pressed'),
  ).toBe('true');
});

test('an agent editing your page starts following only while you follow no one', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');

  expect(mayFollowAgentEdit('acp-thread-1')).toBe(false);
  await userEvent.click(
    screen.getByRole('button', { name: 'Stop following Lead Person', pressed: true }),
  );
  await expect.poll(() => pill()).toBeNull();

  let followed = false;
  act(() => {
    followed = mayFollowAgentEdit('acp-thread-1');
    followAgentEdit('acp-thread-1');
  });

  expect(followed).toBe(true);
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
});

test('an agent you follow before it shows up is kept until it appears, and stops only after it leaves', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  showPresence([]);

  act(() => {
    requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' });
  });
  expect(pill()?.textContent).toBe('Following Claude');
  act(() => {
    vi.advanceTimersByTime(FOLLOW_CONNECTION_GRACE_MS * 2);
  });
  expect(pill()?.textContent).toBe('Following Claude');

  act(() => {
    awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  });
  act(() => {
    awareness.setLocalStateField('agentPresence', {});
  });
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  act(() => {
    vi.advanceTimersByTime(FOLLOW_CONNECTION_GRACE_MS);
  });

  expect(pill()).toBeNull();
});

test('a page name that fails the page-name check is never opened', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes/.hidden') });
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(context.opened).toEqual([]);
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });

  await expect.poll(() => context.opened).toEqual(['plans']);
});

test("leaving the page you follow an agent on ends the follow, and the follow's own move keeps it", async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  const rerender = showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
  context.activeDocName = 'plans';
  rerender();
  expect(pill()?.textContent).toBe('Following Claude');

  context.activeDocName = 'elsewhere';
  rerender();

  await expect.poll(() => pill()).toBeNull();
});

test('a click outside the agent chat, or on the Following pill, ends the follow', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  const followPill = await vi.waitFor(() => {
    const shown = pill();
    if (shown === null) throw new Error('not following yet');
    return shown;
  });
  await userEvent.click(followPill);

  await expect.poll(() => pill()).toBeNull();
});

test('following an agent stops following a person', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  awareness.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  showPresence([agentWritingIn('notes'), lead]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Lead Person' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Lead Person');

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));

  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  expect(
    document.querySelector('[data-presence-badge="human"]')?.getAttribute('aria-pressed'),
  ).toBe('false');
});

test('switching to another brain ends the follow', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  act(() => switchBrainScope({ brainPath: '/workspace/other' }));

  await expect.poll(() => pill()).toBeNull();
  expect(
    document.querySelector('[data-presence-badge="agent"]')?.getAttribute('aria-pressed'),
  ).toBe('false');
});

test('following keeps working while the avatars are folded away in the header', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  const rerender = showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');

  rerender(false);
  expect(pill()?.textContent).toBe('Following Claude');
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
  expect(pill()?.textContent).toBe('Following Claude');
});

test('an agent whose follow you stopped is not followed again by its next edit until you follow it yourself', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  act(() => {
    followAgentEdit(AGENT_ID);
  });
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');

  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();

  const writer = chatEditThroughItsMcpConnection();
  let followed = true;
  act(() => {
    followed = mayFollowAgentEdit(writer);
    followAgentEdit(writer);
  });
  expect(followed).toBe(false);
  expect(pill()).toBeNull();

  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
});

test('messaging an agent you stopped following lets its edits start following again once that follow ends on its own', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();
  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();

  act(() => {
    requestAgentFollow({ agentId: 'acp-thread-1', name: 'Claude' });
  });
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
  act(() => {
    releaseAgentFollow('acp-thread-1');
  });
  await expect.poll(() => pill()).toBeNull();

  const writer = chatEditThroughItsMcpConnection();
  let followed = false;
  act(() => {
    followed = mayFollowAgentEdit(writer);
    followAgentEdit(writer);
  });
  expect(followed).toBe(true);
  await expect.poll(() => pill()?.textContent).toBe('Following Claude');
});

test('an agent that writes to a second page before the first one opens is still followed to both', async () => {
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  const rerender = showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();

  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('plans') });
  await expect.poll(() => context.opened).toEqual(['plans']);
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('ideas') });
  await expect.poll(() => context.opened).toEqual(['plans', 'ideas']);

  context.activeDocName = 'plans';
  rerender();
  expect(pill()?.textContent).toBe('Following Claude');
  context.activeDocName = 'ideas';
  rerender();

  expect(pill()?.textContent).toBe('Following Claude');
});

test('switching to another brain forgets the agents whose follow you stopped', async () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  awareness.setLocalStateField('agentPresence', { [AGENT_ID]: presence('notes') });
  showPresence([agentWritingIn('notes')]);
  await userEvent.click(screen.getByRole('button', { name: 'Follow Claude' }));
  await expect.poll(() => pill()).not.toBeNull();
  await clickOutsideTheChat();
  await expect.poll(() => pill()).toBeNull();
  expect(mayFollowAgentEdit(AGENT_ID)).toBe(false);

  act(() => switchBrainScope({ brainPath: '/workspace/other' }));

  expect(mayFollowAgentEdit(AGENT_ID)).toBe(true);
});
