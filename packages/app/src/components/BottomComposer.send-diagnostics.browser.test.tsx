import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { TooltipProvider } from '@/components/ui/tooltip';
import { registerAgent, reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { localDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activeDocName: null }),
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/project', pathSeparator: '/' }),
}));
vi.mock('@/hooks/use-selection-context', () => ({
  useSelectionContext: () => null,
  usePublishFrontmatterSelection: () => {},
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => ({ pageMeta: new Map() }),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({
    states: {
      'claude-code': { installed: true },
      codex: { installed: true },
      cursor: { installed: true },
    },
    refresh: () => Promise.resolve(),
  }),
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

const INSTRUCTION = 'please describe the ZEBRA-CANARY-7731 picture';

let uninstall: () => void = () => {};

let query: QueryClient;

function renderComposer() {
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TooltipProvider>
          <TerminalLaunchProvider
            value={{ launchInTerminal: () => {}, installedClis: { claude: true } }}
          >
            <BottomComposer docName="notes" surface="wysiwyg" />
          </TerminalLaunchProvider>
        </TooltipProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

async function exportedText(): Promise<string> {
  return (await localDiagnosticRecording.export()).text();
}

async function agentSends(): Promise<Array<Record<string, unknown>>> {
  const { entries } = JSON.parse(await exportedText()) as {
    entries: ReadonlyArray<Record<string, unknown>>;
  };
  return entries
    .filter((entry) => entry.kind === 'agent-send')
    .map(({ at: _at, kind: _kind, ...facts }) => facts);
}

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
  cleanup();
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
  query.clear();
  Reflect.deleteProperty(window, 'okDesktop');
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

test('a note-window Ask AI send records not-sent when the main window is unavailable and forwarded once it takes the send', async () => {
  const forwarded: unknown[] = [];
  const replies: Array<(result: { ok: boolean; reason?: string }) => void> = [];
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      windowKind: 'note',
      config: {},
      noteWindow: {
        dispatchToMain: (action: unknown) => {
          forwarded.push(action);
          return new Promise((resolve) => replies.push(resolve));
        },
      },
    } as unknown as OkDesktopBridge,
  });
  registerAgent({ source: 'custom', id: 'quick-agent', name: 'Scripted quick-agent' });
  setComposerDraftDoc({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: INSTRUCTION }] }],
  });
  renderComposer();
  try {
    fireEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(forwarded).toHaveLength(1));
    await act(async () => replies.shift()?.({ ok: false, reason: 'main-unavailable' }));
    fireEvent.click(screen.getByTestId('ask-ai-send'));
    await waitFor(() => expect(forwarded).toHaveLength(2));
    await act(async () => replies.shift()?.({ ok: true }));

    await waitFor(async () =>
      expect(await agentSends()).toEqual([
        { composer: 'launcher', outcome: 'not-sent' },
        { composer: 'launcher', outcome: 'forwarded' },
      ]),
    );
    expect(await exportedText()).not.toContain('ZEBRA');
  } finally {
    await act(async () => {
      for (const reply of replies) reply({ ok: false, reason: 'main-unavailable' });
    });
  }
});
