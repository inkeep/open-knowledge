import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { CreateScenario } from '@/components/empty-state/use-create-suggestions';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { HOME_BLOB_SIZE } from '@/components/home/blob/home-blob-size';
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

  async function openNewTab() {
    registerCodex();
    renderInApp(<CreateView />);
    const card = await screen.findByTestId('create-prompt-card');
    await screen.findByTestId('create-with-agent');
    return { card, blob: blobSvg() };
  }

  test('releases the blob when the part above the composer is clicked', async () => {
    const { card, blob } = await openNewTab();
    const above = card.getBoundingClientRect().top - blob.getBoundingClientRect().top;
    expect(above).toBeGreaterThan(HOME_BLOB_SIZE / 2);
    expect(above).toBeLessThan(HOME_BLOB_SIZE);

    await userEvent.click(page.elementLocator(blob), {
      position: { x: HOME_BLOB_SIZE / 2, y: above / 2 },
    });
    await expect.element(page.getByTestId('home-blob-out')).toBeVisible();
    expect(blob.isConnected).toBe(false);
  });

  test('animates while idle and watches the pointer above the composer', async () => {
    const { card, blob } = await openNewTab();
    expect(
      blob
        .getAnimations({ subtree: true })
        .some(
          (animation) =>
            animation.playState === 'running' &&
            animation.effect?.getTiming().iterations === Infinity,
        ),
    ).toBe(true);

    const pose = blob.closest<HTMLElement>('.ok-blob-3d-wrapper');
    await userEvent.hover(page.elementLocator(card));
    await expect.poll(() => pose?.style.transform).toContain('rotate');
  });

  test('stays away when no agent is turned on, since there is no composer to peek over', async () => {
    answerNoAgentsInstalled();
    renderInApp(<CreateView />);

    expect(await screen.findByTestId('create-no-agents')).toBeTruthy();
    expect(screen.queryByTestId('create-prompt-card')).toBeNull();
    expect(findBlob()).toBeNull();
  });
});
