import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import type { HandoffTarget, InstallState, TerminalCli } from '@inkeep/openknowledge-core/handoff';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { createSettingsService, DEVICE_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { i18n } from '@lingui/core';
import { I18nProvider } from '@lingui/react';
import { notifyManager } from '@tanstack/react-query';
import { cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { BottomComposer } from '@/components/BottomComposer';
import { setComposerDraftDoc } from '@/components/composer-draft-store';
import { OpenInAgentContextSubmenu } from '@/components/handoff/OpenInAgentContextSubmenu';
import { TerminalLaunchProvider } from '@/components/handoff/TerminalLaunchContext';
import { SettingsPageOpenerContext } from '@/components/settings/settings-page-opener';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  getDefaultRegisteredAgent,
  getRegisteredAgentOptions,
  registerAgent,
  reloadRegisteredAgentsFromStorage,
} from '@/lib/acp/registered-agents';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { DEVICE_ROOT } from '@/lib/data/query-roots';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import {
  deviceSettingsRequestMethods,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { textWithoutIcons } from '@/test-utils/exact-text.test-helper';
import { memorySettingsStore } from '../../../../server/src/public-api/settings-store-contract.test-helper';
import { AgentMenusSection } from './AgentMenusSection';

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
vi.mock('@/components/handoff/useHandoffDispatch', async () => ({
  ...(await vi.importActual('@/components/handoff/useHandoffDispatch')),
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }),
}));

const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

const installedClis: Partial<Record<TerminalCli, boolean>> = {
  claude: false,
  codex: true,
  cursor: false,
  copilot: false,
  opencode: false,
  pi: false,
  gemini: false,
};

function notInstalled(): Record<HandoffTarget, InstallState> {
  return {
    'claude-code': { installed: false, lastChecked: 1 },
    codex: { installed: false, lastChecked: 1 },
    cursor: { installed: false, lastChecked: 1 },
    copilot: { installed: false, lastChecked: 1 },
    opencode: { installed: false, lastChecked: 1 },
    pi: { installed: false, lastChecked: 1 },
    antigravity: { installed: false, lastChecked: 1 },
    openclaw: { installed: false, lastChecked: 1 },
    hermes: { installed: false, lastChecked: 1 },
  };
}

beforeEach(() => {
  localStorage.clear();
  setComposerDraftDoc(null);
  reloadRegisteredAgentsFromStorage();
  i18n.load('en', {});
  i18n.activate('en');
  window.okDesktop = {
    platform: 'linux',
    windowKind: 'main',
    getPathForFile: (file: File) => `/home/qa/Downloads/${file.name}`,
    config: { mcpLauncher: 'cloud' },
    shell: { detectProtocol: async () => ({ installed: false }) },
    checkTargetExists: async () => true,
    agents: {
      endpoint: async () => ({ brainId: null, endpoint: null }),
      catalog: async () => ({
        agents: [
          {
            source: 'registry',
            id: 'claude-acp',
            name: 'Claude',
            version: '1.0.0',
            supported: true,
            featured: true,
            harness: { cli: 'claude', availability: 'present', credentials: 'present' },
          },
          {
            source: 'registry',
            id: 'goose',
            name: 'Goose',
            version: '1.0.0',
            supported: true,
            featured: false,
            harness: { cli: 'codex', availability: 'not_found', credentials: 'unknown' },
          },
          {
            source: 'registry',
            id: 'cline',
            name: 'Cline',
            version: '3.0.61',
            description: 'Autonomous coding agent',
            supported: true,
            featured: false,
            harness: null,
          },
        ],
        stale: false,
        registryUnreachable: false,
        maxThreads: 8,
      }),
    },
  } as unknown as OkDesktopBridge;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'project',
  });
});

afterEach(() => {
  cleanup();
  delete window.okDesktop;
  switchBrainScope({ brainPath: null });
  setComposerDraftDoc(null);
  localStorage.clear();
  reloadRegisteredAgentsFromStorage();
});

function renderMenusBesideTheirReaders(device = createDeviceSettingsFixture()) {
  render(
    <I18nProvider i18n={i18n}>
      <SettingsPageOpenerContext value={async () => {}}>
        <device.Wrapper>
          <TooltipProvider>
            <TerminalLaunchProvider value={{ launchInTerminal: () => {}, installedClis }}>
              <AgentMenusSection
                installed={{ apps: {}, clis: installedClis }}
                location="Agent connections"
                open={() => {}}
              />
              <BottomComposer docName="field-guide" surface="wysiwyg" />
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger>File actions</DropdownMenuTrigger>
                <DropdownMenuContent>
                  <OpenInAgentContextSubmenu
                    dispatch={async () => ({ ok: true })}
                    input={{
                      docContext: { relativePath: 'notes/today.md' },
                      docPath: '/project/notes/today.md',
                      projectDir: '/project',
                    }}
                    installStates={notInstalled()}
                    isElectronHost
                  />
                </DropdownMenuContent>
              </DropdownMenu>
            </TerminalLaunchProvider>
          </TooltipProvider>
        </device.Wrapper>
      </SettingsPageOpenerContext>
    </I18nProvider>,
  );
  return device;
}

async function openWithAiItems(): Promise<string[]> {
  await page.getByRole('button', { name: 'File actions' }).click();
  await page.getByRole('menuitem', { name: 'Open with AI' }).hover();
  const sub = page.getByRole('menu').last();
  await expect.element(sub.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();
  const items = sub
    .getByRole('menuitem')
    .elements()
    .map((item) => item.getAttribute('aria-label') ?? textWithoutIcons(item));
  await userEvent.keyboard('{Escape}{Escape}');
  await expect.poll(() => page.getByRole('menu').query()).toBeNull();
  return items;
}

async function composerItems(): Promise<string[]> {
  await page.getByRole('button', { name: 'Choose agent' }).click();
  const menu = page.getByRole('menu').last();
  await expect.element(menu.getByRole('menuitem', { name: 'Configure agents' })).toBeVisible();
  const items = menu
    .getByRole('menuitemradio')
    .elements()
    .concat(menu.getByRole('menuitem').elements())
    .map((item) => item.getAttribute('aria-label') ?? textWithoutIcons(item));
  await page.getByRole('button', { name: 'Choose agent' }).click();
  await expect.poll(() => page.getByRole('menu').query()).toBeNull();
  return items;
}

test('the preferred agents section explains where agents are used', async () => {
  renderMenusBesideTheirReaders();
  await expect.element(page.getByRole('heading', { name: 'Preferred agents' })).toBeVisible();
  await expect
    .element(page.getByText('The agents you want to work with within the OpenKnowledge app.'))
    .toBeVisible();
});

test('turning a terminal CLI off on the page removes it from the composer agent menu and from Open with AI', async () => {
  const device = renderMenusBesideTheirReaders();
  const codex = page.getByRole('switch', { name: 'Codex CLI' });
  await expect.element(codex).toBeChecked();
  expect(await openWithAiItems()).toContain('Codex CLI');
  expect(await composerItems()).toContain('Codex CLI');

  await codex.click();

  await expect.element(codex).not.toBeChecked();
  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'terminal:codex': false,
    }),
  );
  expect(await composerItems()).not.toContain('Codex CLI');
  expect(await openWithAiItems()).not.toContain('Codex CLI');
});

test('only agents found on this device get a switch until Show more, in-app ones read from main with no brain shown', async () => {
  switchBrainScope({ brainPath: null });
  renderMenusBesideTheirReaders();
  const terminal = page.getByRole('group', { name: 'Terminal' });
  await expect.element(terminal.getByRole('switch', { name: 'Codex CLI' })).toBeVisible();
  expect(page.getByRole('switch', { name: 'Claude CLI' }).query()).toBeNull();
  const inApp = page.getByRole('group', { name: 'In app' });
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.getByText(/Couldn't reach the agent registry/).query()).toBeNull();
  expect(page.getByRole('switch', { name: 'Goose' }).query()).toBeNull();
  expect(page.getByRole('group', { name: 'External apps' }).query()).toBeNull();
  expect(page.getByRole('switch').elements()).toHaveLength(2);
});

test('registry agents not found on this device wait under Show more, each with a switch that turns it on', async () => {
  switchBrainScope({ brainPath: null });
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In app' });
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.getByRole('switch', { name: 'Cline' }).query()).toBeNull();

  await inApp.getByRole('button', { name: 'Show 2 more' }).click();

  await expect.element(inApp.getByRole('switch', { name: 'Cline' })).not.toBeChecked();
  await expect.element(inApp.getByRole('switch', { name: 'Goose' })).not.toBeChecked();
  await expect.element(inApp.getByText(/Autonomous coding agent/)).toBeVisible();
  await inApp.getByRole('button', { name: 'Show less' }).click();
  expect(inApp.getByRole('switch', { name: 'Cline' }).query()).toBeNull();
});

test('searching the registry finds an agent not on this device, and turning it on adds it to the chat agent menu', async () => {
  const device = renderMenusBesideTheirReaders();
  expect(await composerItems()).not.toContain('Cline');

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('cli');

  const inApp = page.getByRole('group', { name: 'In app' });
  const cline = inApp.getByRole('switch', { name: 'Cline' });
  await expect.element(cline).not.toBeChecked();
  expect(inApp.getByRole('switch', { name: 'Claude' }).query()).toBeNull();
  await expect
    .element(
      page.getByRole('group', { name: 'Terminal' }).getByRole('switch', { name: 'Codex CLI' }),
    )
    .toBeVisible();

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('cline');
  await expect.element(page.getByRole('group', { name: 'Terminal' })).not.toBeInTheDocument();

  await cline.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'in-app:registry:cline': true,
    }),
  );
  await vi.waitFor(() =>
    expect(getRegisteredAgentOptions().map((agent) => agent.id)).toContain('cline'),
  );
  expect(await composerItems()).toContain('Cline');
});

test('a search that matches no agent says so', async () => {
  renderMenusBesideTheirReaders();
  await expect.element(page.getByRole('switch', { name: 'Claude' })).toBeVisible();

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('zzz');

  await expect
    .element(page.getByRole('status').getByText('No agents match your search.'))
    .toBeInTheDocument();
  expect(page.getByRole('switch').query()).toBeNull();
});

test('a catalog read from the saved copy says the registry could not be reached', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  const loaded = await bridge.agents.catalog();
  bridge.agents.catalog = async () => ({ ...loaded, stale: true });
  renderMenusBesideTheirReaders();
  await expect
    .element(
      page
        .getByRole('group', { name: 'In app' })
        .getByText("Couldn't reach the agent registry. Showing the agents saved on this computer."),
    )
    .toBeVisible();

  await page.getByRole('searchbox', { name: 'Search agents' }).fill('zzz');

  await expect
    .element(page.getByRole('status').getByText('No agents match your search.'))
    .toBeInTheDocument();
});

test('a registry that could not be reached at all says only your own agents are listed', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  bridge.agents.catalog = async () => ({
    agents: [],
    stale: false,
    registryUnreachable: true,
    maxThreads: 8,
  });
  renderMenusBesideTheirReaders();
  await expect
    .element(
      page
        .getByRole('group', { name: 'In app' })
        .getByText("Couldn't reach the agent registry. Only your own agents are listed."),
    )
    .toBeVisible();
});

test('each agent row shows the agent logo beside its name', async () => {
  switchBrainScope({ brainPath: null });
  renderMenusBesideTheirReaders();
  for (const [name, logo] of [
    ['Codex CLI', 'Codex icon'],
    ['Claude', 'Claude icon'],
  ] as const) {
    const toggle = page.getByRole('switch', { name });
    await expect.element(toggle).toBeVisible();
    const label = toggle
      .element()
      .closest('[data-slot="field"]')
      ?.querySelector('[data-slot="field-label"]');
    expect(label?.querySelector('svg title')?.textContent).toBe(logo);
  }
});

function registerClaudeAsDefaultBesideGoose() {
  registerAgent({ source: 'registry', id: 'goose', name: 'Goose', supported: true });
  registerAgent({
    source: 'registry',
    id: 'claude-acp',
    name: 'Claude',
    supported: true,
    featured: true,
  });
}

test('turning the default in-app agent off passes the launch default to the next shown agent once saved', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const claude = page.getByRole('group', { name: 'In app' }).getByRole('switch', {
    name: 'Claude',
  });
  await expect.element(claude).toBeChecked();

  await claude.click();

  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'in-app:registry:claude-acp': false,
    }),
  );
  await vi.waitFor(() => expect(getDefaultRegisteredAgent()?.id).toBe('goose'));
});

test('a refused save leaves the switch, the registered agents and the launch default as they were', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  device.endpoint.answerLocal('device.settings.update', () =>
    unreadableDeviceSettingsResponse('The agents group is not a mapping.'),
  );
  const claude = page.getByRole('group', { name: 'In app' }).getByRole('switch', {
    name: 'Claude',
  });
  await expect.element(claude).toBeChecked();

  await claude.click();

  await vi.waitFor(() =>
    expect(device.endpoint.requests.some((request) => request.method === 'PATCH')).toBe(true),
  );
  await expect.element(claude).toBeChecked();
  await expect
    .element(page.getByRole('group', { name: 'In app' }).getByText('Not saved'))
    .toBeVisible();
  expect(deviceSettingsRequestMethods(device.endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
  expect(getDefaultRegisteredAgent()?.id).toBe('claude-acp');
  expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({});
});

test('a failed in-app agent read says so instead of an empty group, and Try again reads it again', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  const loaded = await bridge.agents.catalog();
  let reads = 0;
  bridge.agents.catalog = async () => {
    reads += 1;
    if (reads === 1) throw new Error('The agent host did not answer in time.');
    return loaded;
  };
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In app' });

  await expect.element(inApp.getByText("Couldn't load your agents.")).toBeVisible();
  expect(inApp.getByRole('switch').query()).toBeNull();

  await inApp.getByRole('button', { name: 'Try again' }).click();

  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.getByText("Couldn't load your agents.").query()).toBeNull();
});

const CATALOG_KEY = [DEVICE_ROOT, 'agent-catalog'];

function renderedQueryUpdates(): Promise<void> {
  return new Promise((resolve) => notifyManager.schedule(resolve));
}

test('the In app group shows a busy placeholder while the agents are first read', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  const loaded = await bridge.agents.catalog();
  let answer: (() => void) | undefined;
  bridge.agents.catalog = () =>
    new Promise((resolve) => {
      answer = () => resolve(loaded);
    });
  renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In app' });

  await expect.element(inApp.getByText('Loading')).toBeInTheDocument();
  expect(inApp.element().querySelector('[aria-busy="true"]')).not.toBeNull();
  answer?.();

  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
  expect(inApp.element().querySelector('[aria-busy="true"]')).toBeNull();
});

test('Try again keeps keyboard focus while the agents are read again', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  const loaded = await bridge.agents.catalog();
  let reads = 0;
  let answer: (() => void) | undefined;
  bridge.agents.catalog = () => {
    reads += 1;
    if (reads === 1) return Promise.reject(new Error('The agent host did not answer in time.'));
    return new Promise((resolve) => {
      answer = () => resolve(loaded);
    });
  };
  const device = renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In app' });
  const retry = inApp.getByRole('button', { name: 'Try again' });
  await expect.element(retry).toBeVisible();
  retry.element().focus();

  await userEvent.keyboard('{Enter}');
  await vi.waitFor(() => {
    expect(reads).toBe(2);
    expect(device.client.getQueryState(CATALOG_KEY)?.fetchStatus).toBe('fetching');
  });
  await renderedQueryUpdates();

  expect(document.activeElement).toBe(retry.query());
  answer?.();
  await expect.element(inApp.getByRole('switch', { name: 'Claude' })).toBeChecked();
});

test('a failed re-read with agents already listed keeps the rows and raises no alert', async () => {
  const bridge = window.okDesktop as OkDesktopBridge;
  const loaded = await bridge.agents.catalog();
  let reads = 0;
  bridge.agents.catalog = async () => {
    reads += 1;
    if (reads > 1) throw new Error('The agent host did not answer in time.');
    return loaded;
  };
  const device = renderMenusBesideTheirReaders();
  const inApp = page.getByRole('group', { name: 'In app' });
  const claude = inApp.getByRole('switch', { name: 'Claude' });
  await expect.element(claude).toBeChecked();

  await device.client.refetchQueries({ queryKey: CATALOG_KEY });
  expect(device.client.getQueryState(CATALOG_KEY)).toMatchObject({
    status: 'error',
    errorUpdateCount: 1,
  });
  await renderedQueryUpdates();

  expect(inApp.getByText("Couldn't load your agents.").query()).toBeNull();
  expect(inApp.getByRole('alert').query()).toBeNull();
  await expect.element(claude).toBeChecked();
});

function holdDeviceSettingsWrites(device: ReturnType<typeof createDeviceSettingsFixture>) {
  const stored = createSettingsService({
    settings: DEVICE_SETTINGS,
    store: memorySettingsStore({}),
  });
  const held: Array<(answer: 'save' | 'refuse') => void> = [];
  device.endpoint.answerLocal('device.settings.get', () => stored.read({ canChange: true }));
  device.endpoint.answerLocal('device.settings.update', async (request) => {
    const change: unknown = await request.json();
    const answer = await new Promise<'save' | 'refuse'>((resolve) => held.push(resolve));
    if (answer === 'refuse')
      return unreadableDeviceSettingsResponse('The agents group is not a mapping.');
    await stored.change(change);
    return stored.read({ canChange: true });
  });
  return {
    held: () => held.length,
    answerNext: (answer: 'save' | 'refuse') => held.shift()?.(answer),
    answerAll: (answer: 'save' | 'refuse') => {
      for (const resolve of held.splice(0)) resolve(answer);
    },
    menus: async () => (await stored.read({ canChange: true })).settings['agents.inMenus']?.value,
  };
}

test('a switch flipped while another is still saving never carries that refused change into storage', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In app' }).getByRole('switch', {
    name: 'Claude',
  });
  const codex = page.getByRole('switch', { name: 'Codex CLI' });
  await expect.element(claude).toBeChecked();
  const beforeWrite = deviceSettingsRequestMethods(device.endpoint).length;

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  await codex.click();
  writes.answerNext('refuse');
  await vi.waitFor(() => {
    writes.answerAll('save');
    expect(device.client.isMutating()).toBe(0);
  });

  const menus = (await writes.menus()) ?? {};
  expect(menus['in-app:registry:claude-acp']).toBeUndefined();
  await expect.element(claude).toBeChecked();
  expect(codex.element().getAttribute('aria-checked')).toBe(
    String(menus['terminal:codex'] !== false),
  );
  expect(getDefaultRegisteredAgent()?.id).toBe('claude-acp');
  expect(
    deviceSettingsRequestMethods(device.endpoint)
      .slice(beforeWrite)
      .filter((method) => method === 'GET'),
  ).toEqual(['GET']);
});

test('the launch default moves off a turned-off agent even when the page closed before the save answered', async () => {
  registerClaudeAsDefaultBesideGoose();
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In app' }).getByRole('switch', {
    name: 'Claude',
  });
  await expect.element(claude).toBeChecked();

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  cleanup();
  writes.answerNext('save');
  await vi.waitFor(async () =>
    expect(await writes.menus()).toEqual({ 'in-app:registry:claude-acp': false }),
  );
  await vi.waitFor(() => expect(device.client.isMutating()).toBe(0));
  renderMenusBesideTheirReaders(device);

  await expect
    .element(page.getByRole('group', { name: 'In app' }).getByRole('switch', { name: 'Claude' }))
    .not.toBeChecked();
  await vi.waitFor(() => expect(getDefaultRegisteredAgent()?.id).toBe('goose'));
});

test('turning an in-app agent back on registers it only once the device saves the change', async () => {
  const device = renderMenusBesideTheirReaders();
  const writes = holdDeviceSettingsWrites(device);
  const claude = page.getByRole('group', { name: 'In app' }).getByRole('switch', {
    name: 'Claude',
  });
  const registeredIds = () => getRegisteredAgentOptions().map((agent) => agent.id);
  const settled = () => vi.waitFor(() => expect(device.client.isMutating()).toBe(0));
  await expect.element(claude).toBeChecked();
  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  writes.answerNext('save');
  await settled();
  await expect.element(claude).not.toBeChecked();

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  expect(registeredIds()).not.toContain('claude-acp');
  writes.answerNext('refuse');
  await settled();
  await expect.element(claude).not.toBeChecked();
  expect(registeredIds()).not.toContain('claude-acp');
  expect(deviceSettingsRequestMethods(device.endpoint).slice(-2)).toEqual(['PATCH', 'GET']);

  await claude.click();
  await vi.waitFor(() => expect(writes.held()).toBe(1));
  writes.answerNext('save');
  await vi.waitFor(() => expect(registeredIds()).toContain('claude-acp'));
});
