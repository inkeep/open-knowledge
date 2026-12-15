import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { RAGE_STREAK_TO_REVEAL } from '@/components/blob-run/ok-blob-runner-logic';
import type { CreateScenario } from '@/components/empty-state/use-create-suggestions';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { HOME_BLOB_SIZE } from '@/components/home/blob/home-blob-size';
import { OkBlob } from '@/components/OkBlob';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { subscribeToCreateTopLevelFile } from '@/lib/create-file-events';

vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/tmp/field-notes', pathSeparator: '/' }),
}));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble(),
  useOptionalPageList: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true })) }),
}));

const { CreatePromptComposer } = await import('./CreatePromptComposer');
const { CreateView, NewFileLink } = await import('./CreateView');

let query: QueryClient;

function registerCodex() {
  window.okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: {},
    shell: { detectProtocol: async () => ({ installed: true }) },
  } as unknown as OkDesktopBridge;
  localStorage.setItem(
    'ok-acp-registered-agents-v1',
    JSON.stringify({
      agents: [{ source: 'registry', id: 'codex-acp', name: 'Codex' }],
      defaultKey: 'registry:codex-acp',
    }),
  );
  reloadRegisteredAgentsFromStorage();
}

function renderInApp(ui: ReactNode) {
  return render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <TerminalLaunchProvider value={null}>
          <TooltipProvider>{ui}</TooltipProvider>
        </TerminalLaunchProvider>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function renderComposer(scenario: CreateScenario) {
  renderInApp(<CreatePromptComposer scenario={scenario} actions={<NewFileLink />} />);
}

function answerNoAgentsInstalled() {
  const fetch = globalThis.fetch;
  const installedAgents = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : input, location.href);
    if (url.origin === location.origin && url.pathname === '/v1/local/agents/installed') {
      return Promise.resolve(Response.json({ claude: false, codex: false, cursor: false }));
    }
    return fetch(input, init);
  });
  onTestFinished(() => installedAgents.mockRestore());
}

beforeEach(() => {
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  cleanup();
  query.clear();
  delete window.okDesktop;
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('the create composer offers a new file beside it', () => {
  test.each(['new-project', 'existing-repo'] as const)(
    'with an agent installed, in the %s scenario',
    async (scenario) => {
      registerCodex();
      const started = vi.fn();
      onTestFinished(subscribeToCreateTopLevelFile(started));
      renderComposer(scenario);

      expect(await screen.findByTestId('create-with-agent')).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: /or create a new file/ }));

      expect(started).toHaveBeenCalledTimes(1);
    },
  );

  test('with no agent installed, under the no-agents notice', async () => {
    answerNoAgentsInstalled();

    const started = vi.fn();
    onTestFinished(subscribeToCreateTopLevelFile(started));
    renderComposer('new-project');

    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: /or create a new file/ }));

    expect(started).toHaveBeenCalledTimes(1);
  });
});

describe('what the create composer asks for', () => {
  test.each([
    {
      scenario: 'existing-repo',
      brain: 'a brain with files',
      placeholder: 'Ask anything, or describe what you want to make',
      required: 'Type a question or request to continue',
      prompts: false,
    },
    {
      scenario: 'new-project',
      brain: 'an empty brain',
      placeholder: 'A team knowledge base, a personal wiki, project docs...',
      required: 'Describe what you want to create to continue',
      prompts: true,
    },
  ] as const)('in $brain', async ({ scenario, placeholder, required, prompts }) => {
    registerCodex();
    renderComposer(scenario);

    const box = await screen.findByRole('textbox', { name: 'Ask an agent' });
    await expect
      .poll(() => box.querySelector('[data-placeholder]')?.getAttribute('data-placeholder'))
      .toBe(placeholder);
    expect(screen.queryByText('Try a prompt') !== null).toBe(prompts);

    await userEvent.click(await screen.findByTestId('create-with-agent'));
    expect((await screen.findByTestId('create-input-required')).textContent).toBe(required);
  });
});

describe('the blob at the composer of a new tab', () => {
  function findBlob() {
    return document.querySelector('.ok-blob-3d-wrapper svg');
  }

  function blobSvg() {
    const svg = findBlob();
    if (svg === null) throw new Error('the new tab drew no blob');
    return svg;
  }

  function animationCount(svg: Element) {
    return svg.getAnimations({ subtree: true }).length;
  }

  async function openNewTab(onRageStreak?: () => void) {
    registerCodex();
    renderInApp(<CreateView onRageStreak={onRageStreak} />);
    const card = await screen.findByTestId('create-prompt-card');
    await screen.findByTestId('create-with-agent');
    return { card, blob: blobSvg() };
  }

  function holdResetTimer() {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
  }

  test('starts Blob Run when the part above the composer is clicked over and over', async () => {
    const onRageStreak = vi.fn();
    const { card, blob } = await openNewTab(onRageStreak);
    const above = card.getBoundingClientRect().top - blob.getBoundingClientRect().top;
    expect(above).toBeGreaterThan(HOME_BLOB_SIZE / 2);
    expect(above).toBeLessThan(HOME_BLOB_SIZE);

    holdResetTimer();
    let clock = 10_000;
    const now = vi.spyOn(performance, 'now');
    onTestFinished(() => now.mockRestore());
    for (let i = 0; i < RAGE_STREAK_TO_REVEAL * 2 && onRageStreak.mock.calls.length === 0; i++) {
      clock += 100;
      now.mockReturnValue(clock);
      await userEvent.click(page.elementLocator(blob), {
        position: { x: HOME_BLOB_SIZE / 2, y: above / 2 },
      });
    }
    expect(onRageStreak).toHaveBeenCalledTimes(1);
  });

  test('watches the pointer but has no idle animation, and bounces when clicked', async () => {
    const usual = render(<OkBlob />);
    expect(animationCount(blobSvg())).toBeGreaterThan(0);
    usual.unmount();

    const { card, blob } = await openNewTab();
    const pose = blob.closest<HTMLElement>('.ok-blob-3d-wrapper');
    await userEvent.hover(page.elementLocator(card));
    await expect.poll(() => pose?.style.transform).toContain('rotate');
    expect(animationCount(blob)).toBe(0);

    holdResetTimer();
    await userEvent.click(page.elementLocator(blob), {
      position: { x: HOME_BLOB_SIZE / 2, y: 10 },
    });
    expect(animationCount(blob)).toBeGreaterThan(0);
  });

  test('stays away when no agent is turned on, since there is no composer to peek over', async () => {
    answerNoAgentsInstalled();
    renderInApp(<CreateView />);

    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    expect(screen.queryByTestId('create-prompt-card')).toBeNull();
    expect(findBlob()).toBeNull();
  });
});
