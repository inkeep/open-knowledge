import type {
  OkDesktopBridge,
  OkDesktopWindowKind,
  OkNoteWindowMainAction,
  OkNoteWindowMainActionResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { DesktopTerminalLaunchProvider } from '@/components/handoff/DesktopTerminalLaunchProvider';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import { TooltipProvider } from '@/components/ui/tooltip';
import { reloadRegisteredAgentsFromStorage } from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { catalogBrainPath } from '@/lib/cloud-brain-catalog';

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ systemProvider: null, activePath: null }),
  useOptionalDocumentContext: () => ({ systemProvider: null, activePath: null }),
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
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const TEST_PAGE_PATH = window.location.pathname;

let query: QueryClient;
let releaseDetection: (() => void) | undefined;

function installDesktop(
  brainKind: 'local' | 'cloud',
  detectProtocol: (scheme: string) => Promise<{ installed: boolean }>,
  windowKind: OkDesktopWindowKind = 'main',
) {
  window.okDesktop = {
    platform: 'linux',
    windowKind,
    getPathForFile: (file: File) => `/home/qa/Downloads/${file.name}`,
    config: {},
    shell: { detectProtocol },
    checkTargetExists: async () => true,
  } as unknown as OkDesktopBridge;
  enterBrain(
    brainKind === 'local'
      ? {
          brain: { host: 'device', brainId: issued(parseDeviceBrainId(BRAIN_ID)) },
          server: 'http://127.0.0.1:4100',
          name: 'project',
          folder: '/tmp/project',
        }
      : {
          brain: {
            host: 'cloud',
            account: {
              server: issued(parseCloudServer('https://cloud.example')),
              accountId: 'ada',
            },
            workspaceId: 'workspace',
            brainId: issued(parseCloudBrainId(BRAIN_ID)),
          },
          name: 'project',
        },
  );
}

function renderComposer() {
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <SettingsPageOpenerContext value={async () => {}}>
          <TooltipProvider>
            <BottomComposer documentPath="field-guide" surface="wysiwyg" />
          </TooltipProvider>
        </SettingsPageOpenerContext>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

function renderDesktopComposer() {
  render(
    <I18nProvider i18n={i18n}>
      <QueryClientProvider client={query}>
        <SettingsPageOpenerContext value={async () => {}}>
          <TooltipProvider>
            <DesktopTerminalLaunchProvider bridge={window.okDesktop ?? null}>
              <BottomComposer documentPath="field-guide" surface="wysiwyg" />
            </DesktopTerminalLaunchProvider>
          </TooltipProvider>
        </SettingsPageOpenerContext>
      </QueryClientProvider>
    </I18nProvider>,
  );
}

async function openAgentMenu() {
  await page.getByRole('button', { name: 'Choose agent' }).click();
  const menu = page.getByRole('menu');
  await expect.element(menu.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();
  return menu;
}

beforeEach(() => {
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  query = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  window.history.replaceState(null, '', TEST_PAGE_PATH);
  releaseDetection?.();
  releaseDetection = undefined;
  cleanup();
  query.clear();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

describe('Ask AI agent chooser in a Cloud brain with no terminal', () => {
  test('lists an installed terminal CLI greyed out instead of leaving it out', async () => {
    installDesktop('cloud', async () => ({ installed: true }));
    Object.assign(window.okDesktop ?? {}, {
      terminal: { cliInstalledMap: async () => ({ claude: true, codex: false }) },
    });
    renderComposer();

    const menu = await openAgentMenu();

    const claudeCli = menu.getByRole('menuitem', {
      name: 'Claude CLI, terminal unavailable on this computer',
    });
    await expect.element(claudeCli).toHaveAttribute('aria-disabled', 'true');
    expect(menu.getByRole('menuitem', { name: /Codex CLI/ }).query()).toBeNull();

    for (let step = 0; step < 12 && document.activeElement !== claudeCli.element(); step++)
      await userEvent.keyboard('{ArrowDown}');
    await expect.element(claudeCli).toHaveFocus();
    await userEvent.keyboard('{Enter}');
    await expect.element(claudeCli).toBeVisible();
  });
});

function installCloudBrainWithoutFolderSync(
  windowKind: 'main' | 'note',
  computerRunsTerminals: boolean,
  mainAnswers: OkNoteWindowMainActionResult | Promise<OkNoteWindowMainActionResult> = { ok: true },
) {
  const forwarded: OkNoteWindowMainAction[] = [];
  installDesktop('cloud', async () => ({ installed: true }), windowKind);
  Object.assign(window.okDesktop ?? {}, {
    config: { ptyAvailable: computerRunsTerminals },
    terminal: { cliInstalledMap: async () => ({ claude: true, codex: false }) },
    cloud: { onFolderState: () => () => {} },
    menu: {
      dispatch: async () => ({ terminalCapable: windowKind === 'main' && computerRunsTerminals }),
    },
    noteWindow: {
      dispatchToMain: async (action: OkNoteWindowMainAction) => {
        forwarded.push(action);
        return mainAnswers;
      },
    },
  });
  return { forwarded };
}

describe('Ask AI agent chooser in a desktop Cloud brain without folder sync', () => {
  test.each(['main', 'note'] as const)(
    'offers an installed terminal CLI in the %s window of a computer that runs terminals',
    async (windowKind) => {
      installCloudBrainWithoutFolderSync(windowKind, true);
      renderDesktopComposer();

      const menu = await openAgentMenu();

      const claudeCli = menu.getByRole('menuitem', { name: 'Claude CLI', exact: true });
      await expect.element(claudeCli).toBeVisible();
      expect(claudeCli.element().getAttribute('aria-disabled')).toBeNull();
      expect(menu.getByText(/synced folder/).query()).toBeNull();
    },
  );

  test.each(['main', 'note'] as const)(
    'greys an installed terminal CLI as unavailable on this computer in the %s window of a computer that runs no terminal',
    async (windowKind) => {
      installCloudBrainWithoutFolderSync(windowKind, false);
      renderDesktopComposer();

      const menu = await openAgentMenu();

      const claudeCli = menu.getByRole('menuitem', {
        name: 'Claude CLI, terminal unavailable on this computer',
        exact: true,
      });
      await expect.element(claudeCli).toHaveAttribute('aria-disabled', 'true');
      expect(claudeCli.element().textContent).toContain('Unavailable on this computer');
      expect(menu.getByText(/synced folder/).query()).toBeNull();
    },
  );

  test("a terminal CLI picked in a note window is sent to the brain's main window to start", async () => {
    const { forwarded } = installCloudBrainWithoutFolderSync('note', true);
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'summarize the plan' }] }],
    });
    renderDesktopComposer();

    const menu = await openAgentMenu();
    await menu.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await page.getByTestId('ask-ai-send').click();

    await expect.poll(() => forwarded).toHaveLength(1);
    const [launch] = forwarded;
    expect(launch).toMatchObject({ kind: 'terminal-launch', cli: 'claude', stage: false });
    expect(launch?.kind === 'terminal-launch' ? launch.prompt : '').toContain('summarize the plan');
    await expect
      .poll(() => page.getByRole('textbox', { name: 'Ask AI' }).element().textContent)
      .toBe('');
  });

  test('an edit made before the main window accepts a terminal CLI send stays in the note window', async () => {
    const answer = Promise.withResolvers<OkNoteWindowMainActionResult>();
    const { forwarded } = installCloudBrainWithoutFolderSync('note', true, answer.promise);
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'summarize the plan' }] }],
    });
    renderDesktopComposer();

    const menu = await openAgentMenu();
    await menu.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await page.getByTestId('ask-ai-send').click();
    await expect.poll(() => forwarded).toHaveLength(1);
    await expect
      .element(page.getByTestId('composer-submission-status'))
      .toHaveTextContent('Sending');

    const prompt = page.getByRole('textbox', { name: 'Ask AI' });
    await prompt.click();
    await userEvent.keyboard('{ControlOrMeta>}a{/ControlOrMeta}');
    await userEvent.keyboard('summarize the plan today');
    await expect.poll(() => prompt.element().textContent).toBe('summarize the plan today');
    answer.resolve({ ok: true });

    await expect
      .element(page.getByTestId('composer-submission-status'))
      .not.toHaveTextContent('Sending');
    expect(prompt.element().textContent).toBe('summarize the plan today');
  });

  test('a terminal CLI send the main window declines keeps the note window draft and says it was not sent', async () => {
    const { forwarded } = installCloudBrainWithoutFolderSync('note', true, {
      ok: false,
      reason: 'not-note-window',
    });
    setComposerDraftDoc({
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: 'summarize the plan' }] }],
    });
    renderDesktopComposer();

    const menu = await openAgentMenu();
    await menu.getByRole('menuitem', { name: 'Claude CLI', exact: true }).click();
    await page.getByTestId('ask-ai-send').click();

    await expect.poll(() => forwarded).toHaveLength(1);
    await expect
      .element(page.getByText('Message not sent. Your draft was kept. Reconnect and try again.'))
      .toBeVisible();
    await expect
      .element(page.getByRole('textbox', { name: 'Ask AI' }))
      .toHaveTextContent('summarize the plan');
  });
});

describe('Ask AI agent chooser in a Cloud brain in the browser', () => {
  test('shows a settled empty state instead of an endless check, since installed-app detection is off', async () => {
    window.history.replaceState(null, '', catalogBrainPath('acme', 'field-notes'));
    renderComposer();

    const menu = await openAgentMenu();

    await expect.poll(() => menu.element().textContent).toContain('No agents enabled');
    expect(menu.getByText('Checking for agents').query()).toBeNull();
  });
});

describe('Ask AI agent chooser on desktop', () => {
  test('a Cloud brain offers every installed external app, not only ones switched on by hand', async () => {
    const detectProtocol = vi.fn(async () => ({ installed: true }));
    installDesktop('cloud', detectProtocol);
    renderComposer();

    const menu = await openAgentMenu();

    await expect.element(menu.getByRole('menuitem', { name: 'Claude Desktop' })).toBeVisible();
    await expect.element(menu.getByRole('menuitem', { name: 'ChatGPT Desktop' })).toBeVisible();
    await expect.element(menu.getByRole('menuitem', { name: 'Cursor Desktop' })).toBeVisible();
    expect(
      menu
        .getByRole('menuitem', { name: 'ChatGPT Desktop' })
        .element()
        .getAttribute('aria-disabled'),
    ).not.toBe('true');
    expect(detectProtocol).toHaveBeenCalled();
  });

  test('a local brain shows the check while installed-app detection runs, then settles', async () => {
    const detection = Promise.withResolvers<void>();
    releaseDetection = detection.resolve;
    const detectProtocol = vi.fn(async () => {
      await detection.promise;
      return { installed: false };
    });
    installDesktop('local', detectProtocol);
    renderComposer();

    const menu = await openAgentMenu();

    await expect.element(menu.getByText('Checking for agents')).toBeVisible();
    expect(detectProtocol).toHaveBeenCalled();

    detection.resolve();

    await expect.element(menu.getByText('No agents enabled')).toBeVisible();
    expect(menu.getByText('Checking for agents').query()).toBeNull();
  });
});
