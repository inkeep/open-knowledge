import type { HocuspocusProvider } from '@hocuspocus/provider';
import { FALLBACK_LOCALE } from '@inkeep/openknowledge-core/i18n/resolve-locale';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { messageText } from '@/lib/named-message';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { AgentFollowHost } from './AgentFollowHost';
import { agentPresenceLabel } from './agent-tooltip-name';
import { FollowFrame } from './FollowFrame';
import { followAgentEdit, publishAgentFollow } from './follow-target-store';
import { PresenceBar } from './PresenceBar';
import type { AgentParticipant } from './participant-model';

const roster = new Map([
  ['usr_omar', 'Omar'],
  ['usr_sheila', 'Sheila'],
]);

vi.mock('@/hooks/use-mention-name', () => ({
  useMentionNames: (enabled: boolean) => ({
    nameOf: (userId: string) => (enabled ? roster.get(userId) : undefined),
    deactivated: () => false,
    pending: false,
  }),
}));
const context = vi.hoisted(() => ({ systemProvider: null as unknown }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: 'roadmap',
    systemProvider: context.systemProvider,
    openDocument: () => {},
    readOnlyDocument: undefined,
  }),
}));
vi.mock('./use-collaborator-follow', () => ({
  useCollaboratorFollow: () => ({
    target: null,
    startFollowing: () => {},
    stopFollowing: () => {},
  }),
}));

let cloudPage: HTMLMetaElement | null = null;

beforeEach(() => {
  cloudPage = markPageAsCloudWeb();
});

afterEach(() => {
  cloudPage?.remove();
  publishAgentFollow(null);
  cleanup();
  context.systemProvider = null;
});

function agent(
  agentId: string,
  principalId?: string,
  shown: Partial<AgentPresenceEntry> = {},
): AgentParticipant {
  const presence: AgentPresenceEntry = {
    displayName: 'Codex',
    icon: 'openai',
    color: '#10a37f',
    currentDoc: 'roadmap',
    mode: 'idle',
    ts: Date.now(),
    ...(principalId === undefined ? {} : { principalId }),
    ...shown,
  };
  return { kind: 'agent', agentId, presence };
}

function publishPresence(participants: readonly AgentParticipant[]): void {
  const document = new Y.Doc();
  const awareness = new Awareness(document);
  onTestFinished(() => document.destroy());
  awareness.setLocalStateField(
    'agentPresence',
    Object.fromEntries(participants.map(({ agentId, presence }) => [agentId, presence])),
  );
  context.systemProvider = {
    document,
    awareness,
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

function signedInAs(principalId: string): void {
  setBrowserBrainId('brain-agent-owner');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
  onTestFinished(() => setBrowserBrainId(null));
}

function showFollowing(participants: readonly AgentParticipant[]) {
  publishPresence(participants);
  return renderWithI18n(
    <TooltipProvider>
      <AgentFollowHost />
      <PresenceBar current={[...participants]} crossDoc={[]} />
      <FollowFrame />
    </TooltipProvider>,
  );
}

function followStatus(): string | null | undefined {
  return document.querySelector('[data-follow-pill] ~ [role="status"]')?.textContent;
}

function pillLabel(): string | null | undefined {
  return document.querySelector('[data-follow-pill]')?.getAttribute('aria-label');
}

function showPresence(participants: readonly AgentParticipant[]) {
  return renderWithI18n(
    <TooltipProvider>
      <PresenceBar current={[...participants]} crossDoc={[]} />
    </TooltipProvider>,
  );
}

test("names each agent's owner in history's wording", () => {
  showPresence([agent('agent-omar-codex', 'usr_omar'), agent('agent-sheila-codex', 'usr_sheila')]);

  expect(screen.getByRole('button', { name: "Follow Omar's Codex" })).toBeTruthy();
  expect(screen.getByRole('button', { name: "Follow Sheila's Codex" })).toBeTruthy();
});

test('keeps the agent name alone when its owner is not a known member', () => {
  showPresence([agent('agent-anonymous-codex'), agent('agent-stranger-codex', 'usr_stranger')]);

  expect(screen.getAllByRole('button', { name: 'Follow Codex' })).toHaveLength(2);
});

test("the follow pill names the followed agent's owner, as its avatar does", () => {
  publishAgentFollow({
    target: {
      agentId: 'agent-omar-codex',
      name: 'Codex',
      color: '#10a37f',
      currentDoc: 'roadmap',
      principalId: 'usr_omar',
    },
    stop: () => {},
  });

  renderWithI18n(<FollowFrame />);

  expect(screen.getByRole('button', { name: "Stop following Omar's Codex" })).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe("Following Omar's Codex");
});

test("a follow an agent's edit starts names the agent's owner in the pill", async () => {
  showFollowing([agent('agent-omar-codex', 'usr_omar')]);

  act(() => followAgentEdit('agent-omar-codex'));

  await expect.poll(followStatus).toBe("Following Omar's Codex");
  expect(pillLabel()).toBe("Stop following Omar's Codex");
});

test('following your own agent from its avatar names you as its owner in the pill', async () => {
  signedInAs('usr_sheila');
  showFollowing([agent('agent-writer-sheila', 'usr_sheila', { threadId: 'thread-9' })]);

  await userEvent.click(screen.getByRole('button', { name: "Follow Sheila's Codex" }));

  await expect.poll(followStatus).toBe("Following Sheila's Codex");
});

test("the pill shows the owner's name as a name", async () => {
  showFollowing([agent('agent-omar-codex', 'usr_omar')]);

  act(() => followAgentEdit('agent-omar-codex'));

  await expect.poll(followStatus).toBe("Following Omar's Codex");
  const names = [...document.querySelectorAll('[data-follow-pill] [data-slot="entity-name"]')].map(
    (name) => name.textContent,
  );
  expect(names).toEqual(['Omar', 'Codex']);
});

test('the pill names an unnamed agent of a known owner as its avatar does, in another language', async () => {
  await dynamicActivate('es');
  onTestFinished(() => dynamicActivate(FALLBACK_LOCALE));
  const unnamed = agent('agent-omar-unnamed', 'usr_omar', { displayName: '', icon: 'unlisted' });
  const label = messageText(agentPresenceLabel(unnamed.presence, 'Omar'));
  showFollowing([unnamed]);

  await userEvent.click(screen.getByRole('button', { name: /^Seguir a / }));

  await expect.poll(followStatus).toContain(label);
});
