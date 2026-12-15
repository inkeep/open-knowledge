import type { AgentPresenceEntry } from '@inkeep/openknowledge-core';
import { renderToString } from 'react-dom/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import * as actualDocumentContext from '@/editor/DocumentContext';
import * as actualUseMentionName from '@/hooks/use-mention-name';
import type { AgentParticipant } from './use-presence';
import * as actualUseSyncStatus from './use-sync-status';

let currentAgents: AgentParticipant[] = [];
let crossDocAgents: AgentParticipant[] = [];
let mockActiveDocName: string | null = null;

vi.doMock('@/editor/DocumentContext', () => ({
  ...actualDocumentContext,
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: mockActiveDocName,
    systemProvider: null,
  }),
}));

vi.doMock('./use-sync-status', () => ({
  ...actualUseSyncStatus,
  useSyncStatus: () => ({ state: 'clean' }),
}));

vi.doMock('@/hooks/use-mention-name', () => ({
  ...actualUseMentionName,
  useMentionNames: () => ({ nameOf: () => undefined, deactivated: () => false, pending: false }),
}));

const { PresenceBar } = await import('./PresenceBar');

function agent(
  agentId: string,
  icon = 'claude',
  currentDoc: string | null = 'x.md',
): AgentParticipant {
  const presence: AgentPresenceEntry = {
    displayName: `Agent-${agentId}`,
    icon,
    color: '#d97757',
    currentDoc,
    mode: 'idle',
    ts: Date.now(),
  };
  return { kind: 'agent', agentId, presence };
}

afterEach(() => {
  currentAgents = [];
  crossDocAgents = [];
  mockActiveDocName = null;
});

describe('PresenceBar avatar click wiring', () => {
  test('each current-doc agent avatar is a button that follows the agent', () => {
    currentAgents = [agent('abc', 'claude', 'notes.md')];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-presence-badge="agent"');
    expect(html).toContain('<button');
    expect(html).toContain('aria-label="Follow Agent-abc"');
    expect(html).toContain('aria-pressed="false"');
  });

  test('each cross-doc agent avatar is also a button (regression guard for D-P9 LOCKED)', () => {
    crossDocAgents = [agent('zzz', 'cursor', 'other.md')];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-presence-badge="agent"');
    expect(html).toContain('data-presence-crossdoc="true"');
    expect(html).toContain('aria-label="Follow Agent-zzz"');
  });

  test('a connected agent that has not written yet can still be followed', () => {
    crossDocAgents = [agent('idle', 'claude', '(connected)')];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    expect(html).toContain('aria-label="Follow Agent-idle"');
  });

  test('a connected agent can be followed with a document selected', () => {
    mockActiveDocName = 'current.md';
    crossDocAgents = [agent('idle', 'claude', '(connected)')];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    expect(html).toContain('<button');
  });

  test('presence bar renders an overflow chip when current-doc agents exceed the visible limit', () => {
    currentAgents = [
      agent('a', 'claude', 'x.md'),
      agent('b', 'cursor', 'x.md'),
      agent('c', 'windsurf', 'x.md'),
      agent('d', 'openai', 'x.md'),
      agent('e', 'cline', 'x.md'),
      agent('f', 'github', 'x.md'),
    ];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    expect(html).toContain('data-slot="presence-overflow"');
  });

  test('brain participants share one row, open-document participants first, with one overflow chip', () => {
    mockActiveDocName = 'x.md';
    currentAgents = [
      agent('a', 'claude', 'x.md'),
      agent('b', 'cursor', 'x.md'),
      agent('c', 'windsurf', 'x.md'),
    ];
    crossDocAgents = [
      agent('d', 'claude', 'y.md'),
      agent('e', 'cursor', 'y.md'),
      agent('f', 'openai', 'z.md'),
      agent('g', 'cline', 'z.md'),
    ];
    const html = renderToString(
      <TooltipProvider>
        <PresenceBar current={currentAgents} crossDoc={crossDocAgents} />
      </TooltipProvider>,
    );
    const visibleOrder = [...html.matchAll(/Follow Agent-(\w)/g)].map((m) => m[1]);
    expect(visibleOrder).toEqual(['a', 'b', 'c', 'd']);
    expect(html.match(/data-slot="presence-overflow"/g)).toHaveLength(1);
    expect(html).toContain('aria-label="3 more participants"');
    expect(html.lastIndexOf('data-presence-badge')).toBeLessThan(
      html.indexOf('data-slot="presence-overflow"'),
    );
  });
});
