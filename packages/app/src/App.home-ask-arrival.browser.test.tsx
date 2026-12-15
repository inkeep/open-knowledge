import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { shellBrainPath } from '@/cloud-web/shell-paths';
import {
  type AgentThreadLaunchDetail,
  subscribeToAgentThreadLaunchRequests,
} from '@/components/handoff/thread-launch-events';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { brainAddressOfRoute } from '@/lib/app-route';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { brainScopeFromPath, switchBrainScope } from '@/lib/brain-scope';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';
import { queryClient } from '@/lib/data/query-client';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import {
  ASK_HASH,
  peekHomeAsk,
  rememberHomeAsk,
  settleHomeAsk,
  takeArrivalPrompt,
} from '@/lib/home-ask';
import { threadAgentId } from '@/lib/unified-agent-store';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const TEST_PAGE_PATH = window.location.pathname;
const CODEX = threadAgentId({ source: 'registry', id: 'codex-acp' });

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: 'ws://localhost:1/collab',
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

vi.doMock('@/lib/use-brain', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useBrain: () => ({ contentDir: '/tmp/field-notes', pathSeparator: '/' }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: () => pageListDouble(),
    useOptionalPageList: () => pageListDouble(),
  };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
      }),
  };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SingleFileModeProvider: ({ children }: { children: ReactNode }) => children,
    useSingleFileMode: () => false,
  };
});

vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ConnectingBanner: () => null };
});

vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, SystemDocSubscriber: () => null };
});

vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorLifecycleFlush: () => null };
});

vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, BackgroundThrottleReporter: () => null };
});

vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});

vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, CommandPalette: () => null };
});

vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, FileSidebar: () => null };
});

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, isNewItemShortcut: () => false, NewItemDialog: () => null };
});

vi.doMock('@/components/ui/sidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { useDocumentContext } = await import('@/editor/DocumentContext');
const { CreatePromptComposer } = await import('@/components/empty-state/CreatePromptComposer');

function NewTabComposer() {
  const { activeNewTabId } = useDocumentContext();
  return activeNewTabId === null ? null : <CreatePromptComposer scenario="existing-repo" />;
}

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: NewTabComposer };
});

const { App } = await import('./App');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');

let settingsApi: SettingsApiFake | undefined;
let launches: AgentThreadLaunchDetail[] = [];
let stopListening: () => void = () => {};

beforeEach(() => {
  settingsApi = installSettingsApi({ brainSettings: { local: {} } });
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
  launches = [];
  stopListening = subscribeToAgentThreadLaunchRequests((detail) => launches.push(detail));
});

afterEach(() => {
  stopListening();
  cleanup();
  queryClient.clear();
  const kept = peekHomeAsk();
  if (kept !== null) settleHomeAsk(kept.id);
  takeArrivalPrompt('/');
  sessionStorage.clear();
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
  setBrowserBrainEntryAccess(null);
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', TEST_PAGE_PATH);
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
});

test('a prompt sent from Home starts a chat in the brain the switch opens, and Home lets it go once the chat starts', async () => {
  rememberHomeAsk({
    brainPath: catalogBrainPath('acme', 'field-notes'),
    prompt: 'Summarize this week',
    agent: CODEX,
    agentName: 'Codex',
  });
  window.history.replaceState(
    null,
    '',
    brainAddressOfRoute(shellBrainPath('acme', 'field-notes'), ASK_HASH),
  );
  switchBrainScope(brainScopeFromPath(window.location.pathname));
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });

  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );

  await expect.poll(() => launches.length).toBe(1);
  expect(launches[0]).toMatchObject({
    agent: { source: 'registry', id: 'codex-acp' },
    prompt: 'Summarize this week',
  });
  expect(peekHomeAsk()?.prompt).toBe('Summarize this week');
  launches[0]?.onSettled?.(true);
  expect(peekHomeAsk()).toBeNull();
});
