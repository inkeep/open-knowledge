// @vitest-environment jsdom

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { TooltipProvider } from '@/components/ui/tooltip';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  ECHO_AGENT,
  type RealAgentHost,
  startRealAgentHost,
} from '@/lib/acp/real-agent-host.test-helper';
import { type AgentThreadClient, getAgentThreadClient } from '@/lib/acp/thread-client';
import { stageThreadDraftContent } from '@/lib/acp/thread-draft-staging';
import { ThreadView } from './ThreadView';

const editor = vi.hoisted(() => ({ activeTarget: null as ResolvedNavigationTarget | null }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: editor.activeTarget,
  }),
  useOptionalDocumentContext: () => ({
    systemProvider: null,
    activePath: null,
    activeTarget: editor.activeTarget,
  }),
}));

const INDEX: ResolvedNavigationTarget = {
  kind: 'doc',
  target: 'notes/index.md',
  documentPath: 'notes/index.md',
};
const ROADMAP: ResolvedNavigationTarget = {
  kind: 'doc',
  target: 'plans/roadmap.md',
  documentPath: 'plans/roadmap.md',
};

type PromptBlock = { type: string; text?: string; uri?: string; name?: string };

let home: string;
let host: RealAgentHost;
let client: AgentThreadClient;
let threadId: string;
let query: QueryClient;
let rerender: (info: ThreadInfo) => void;

beforeEach(async () => {
  i18n.load('en', {});
  i18n.activate('en');
  editor.activeTarget = null;
  setPageListCache({
    pages: new Set(['notes/index.md', 'plans/roadmap.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    pageExtensions: new Map([
      ['notes/index.md', '.md'],
      ['plans/roadmap.md', '.md'],
    ]),
  });
  home = mkdtempSync(join(tmpdir(), 'ok-open-file-'));
  host = await startRealAgentHost({
    agents: [ECHO_AGENT],
    globalDir: home,
    brainSkillSourceDir: null,
  });
  client = host.connect(getAgentThreadClient());
  const created = await client.createThread({
    agent: { source: 'custom', id: ECHO_AGENT.id },
    prompt: 'hello',
  });
  threadId = created.threadId;
  await waitFor(() => expect(turnsEnded()).toBe(1), { timeout: 20_000 });
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  cleanup();
  __resetPageListCacheForTests();
  query.clear();
  client.setUrl(null);
  await host.close();
  rmSync(home, { recursive: true, force: true });
});

function turnsEnded(): number {
  return (client.getThread(threadId)?.events ?? []).filter((event) => event.kind === 'turn_ended')
    .length;
}

function agentSaw(): PromptBlock[][] {
  return (client.getThread(threadId)?.events ?? []).flatMap((event) => {
    if (event.kind !== 'session_update') return [];
    const { update } = event;
    if (update.sessionUpdate !== 'agent_message_chunk' || update.content.type !== 'text') return [];
    const text = update.content.text;
    return text.startsWith('SAW:') ? [JSON.parse(text.slice(4)) as PromptBlock[]] : [];
  });
}

function view(info: ThreadInfo) {
  return (
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <ThreadView info={info} />
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>
  );
}

function show(target: ResolvedNavigationTarget): void {
  editor.activeTarget = target;
  const info = client.getThread(threadId)?.info;
  if (info === undefined) throw new Error('no thread');
  rerender(info);
}

function mount(): void {
  const info = client.getThread(threadId)?.info;
  if (info === undefined) throw new Error('no thread');
  const rendered = render(view(info));
  rerender = (next) => rendered.rerender(view(next));
}

async function send(text: string): Promise<PromptBlock[]> {
  const before = agentSaw().length;
  const ended = turnsEnded();
  await act(async () =>
    stageThreadDraftContent(threadId, {
      doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
      attachments: [],
    }),
  );
  fireEvent.click(screen.getByTestId('agent-thread-send'));
  await waitFor(() => expect(turnsEnded()).toBe(ended + 1), { timeout: 20_000 });
  return agentSaw()[before] ?? [];
}

function links(blocks: PromptBlock[]): string[] {
  return blocks.flatMap((block) => (block.type === 'resource_link' ? [block.name ?? ''] : []));
}

test('with a page open, the message names it and links it', async () => {
  editor.activeTarget = INDEX;
  mount();
  expect(screen.getByTestId('agent-thread-open-file').textContent).toContain('index');
  const blocks = await send("what's on this page?");
  expect(blocks[0]?.text).toBe("Open page: [index](notes/index.md)\n\nwhat's on this page?");
  expect(links(blocks)).toEqual(['notes/index.md']);
  expect(await screen.findByText('index · Current page')).toBeTruthy();
  expect(screen.queryByText('@index')).toBeNull();
});

test('after switching pages, the message names the new page', async () => {
  editor.activeTarget = INDEX;
  mount();
  show(ROADMAP);
  const blocks = await send("what's on this page?");
  expect(blocks[0]?.text).toBe("Open page: [roadmap](plans/roadmap.md)\n\nwhat's on this page?");
  expect(links(blocks)).toEqual(['plans/roadmap.md']);
});

test('removing the open page sends no reference', async () => {
  editor.activeTarget = INDEX;
  mount();
  fireEvent.click(screen.getByRole('button', { name: "Don't send index" }));
  expect(screen.queryByTestId('agent-thread-open-file')).toBeNull();
  const blocks = await send("what's on this page?");
  expect(blocks).toEqual([{ type: 'text', text: "what's on this page?" }]);
});

test('a removed page comes back after switching away and returning to it', async () => {
  editor.activeTarget = INDEX;
  mount();
  fireEvent.click(screen.getByRole('button', { name: "Don't send index" }));
  show(ROADMAP);
  expect(screen.getByTestId('agent-thread-open-file').textContent).toContain('roadmap');
  show(INDEX);
  expect(screen.getByTestId('agent-thread-open-file').textContent).toContain('index');
  const blocks = await send("what's on this page?");
  expect(links(blocks)).toEqual(['notes/index.md']);
});

test('removing the open page from the keyboard leaves focus in the message box', async () => {
  editor.activeTarget = INDEX;
  mount();
  const remove = screen.getByRole('button', { name: "Don't send index" });
  remove.focus();
  fireEvent.click(remove);
  await waitFor(() =>
    expect(screen.getByTestId('agent-thread-composer').contains(document.activeElement)).toBe(true),
  );
});

test('a host that cannot deliver the open page shows no open-page chip', () => {
  editor.activeTarget = INDEX;
  mount();
  expect(screen.getByTestId('agent-thread-open-file')).toBeTruthy();
  const info = client.getThread(threadId)?.info;
  act(() => {
    client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [info] }));
  });
  expect(screen.queryByTestId('agent-thread-open-file')).toBeNull();
});

test('with nothing open, nothing is attached', async () => {
  mount();
  expect(screen.queryByTestId('agent-thread-open-file')).toBeNull();
  const blocks = await send("what's on this page?");
  expect(blocks).toEqual([{ type: 'text', text: "what's on this page?" }]);
});
