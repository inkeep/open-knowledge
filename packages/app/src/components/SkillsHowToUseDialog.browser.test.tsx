import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { Clients } from '@/lib/data/clients/clients';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { hideDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SettingsPageOpenerContext } from './settings/settings-page-opener';

vi.mock('@/components/SkillsSidebarSection', () => ({
  SkillsSidebarSection: () => <p>Skills list</p>,
}));
vi.mock('@/hooks/use-create-blank-skill', () => ({
  useCreateBlankSkill: () => ({ createBlank: async () => {} }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));

const { SkillsSidebarDock } = await import('./SkillsSidebarDock');

const openPage = vi.fn();

const CLOUD_SERVER = 'https://cloud.example';
const BRAIN_ID = '11111111-2222-4333-8444-555555555555';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  Reflect.deleteProperty(window, 'okDesktop');
  history.replaceState(null, '', location.pathname + location.search);
  vi.restoreAllMocks();
  hideDeviceSkills();
  setBrainRuntime(false);
});

function onTheCloudWebApp() {
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
  installClients({ cloudServer: CLOUD_SERVER } as unknown as Clients);
  switchBrainScope({ brainPath: '/acme/handbook' });
  setBrainRuntime(true);
}

function onDesktop(cliCommandName?: string) {
  setBrainRuntime(true);
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...createLocalEndpointStandIn().inputs,
    }),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { config: {}, ...(cliCommandName === undefined ? {} : { cliCommandName }) },
  });
}

function showCloudBrainOnDesktop() {
  onDesktop();
  switchBrainScope({ brainPath: '/acme/handbook' });
  const server = issued(parseCloudServer(CLOUD_SERVER));
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-1' },
      workspaceId: 'workspace-1',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Handbook',
  });
}

async function openHowToUseAs(role: 'viewer' | 'editor') {
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(
    <SettingsPageOpenerContext value={openPage}>
      <TooltipProvider>
        <SkillsSidebarDock />
      </TooltipProvider>
    </SettingsPageOpenerContext>,
  );
  await userEvent.click(screen.getByRole('button', { name: /^How to use skills/ }));
  return screen.findByRole('dialog', { name: "Use this brain's skills from any agent" });
}

async function skillFolderNotes(dialog: HTMLElement) {
  await userEvent.click(within(dialog).getByRole('button', { name: 'About skill folders' }));
  return screen.findByRole('dialog', { name: 'About skill folders' });
}

describe('How to use in the Skills Studio dock', () => {
  test('a viewer on the Cloud web app opens it and copies this brain’s MCP address', async () => {
    onTheCloudWebApp();
    const write = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();

    const page = await openHowToUseAs('viewer');

    expect(screen.queryByRole('button', { name: /^New skill/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Explore skills/ })).toBeNull();
    expect(within(page).getByTitle('cloud.example/mcp')).toBeVisible();
    await userEvent.click(within(page).getByRole('button', { name: 'Copy MCP address' }));
    await vi.waitFor(() => expect(write).toHaveBeenLastCalledWith('https://cloud.example/mcp'));
  });

  test('says how agents reach the skills, with prompts, the CLI command and the docs link', async () => {
    onTheCloudWebApp();

    const page = await openHowToUseAs('editor');

    expect(page).toMatchTextContent(/reach its skills over MCP or the openknowledge command\./);
    expect(within(page).getByText('“What skills does this brain have?”')).toBeVisible();
    expect(within(page).getByText('openknowledge skills list --brain acme/handbook')).toBeVisible();
    expect(within(page).getByRole('link', { name: 'Setup guide for MCP' })).toHaveAttribute(
      'href',
      'https://docs.openknowledge.com/ai-tools/connect-mcp',
    );
    expect(
      within(page).getByRole('link', { name: 'Setup guide for the openknowledge command' }),
    ).toHaveAttribute('href', 'https://docs.openknowledge.com/ai-tools/cli');
  });

  test('the Cloud web app, which has no Global skills, does not explain them', async () => {
    onTheCloudWebApp();

    const page = await openHowToUseAs('editor');

    const notes = await skillFolderNotes(page);
    expect(within(notes).getByText(/Some tools, such as Claude Code/)).toBeVisible();
    expect(within(notes).queryByText(/Global skills stay on this computer/)).toBeNull();
  });

  test('the Cloud web app shows neither the in-app chats line nor Agent connections', async () => {
    onTheCloudWebApp();

    const page = await openHowToUseAs('editor');

    expect(within(page).getByRole('heading', { name: 'Ask for a skill by name' })).toBeVisible();
    expect(
      within(page).queryByText("Chats inside OpenKnowledge already have this brain's skills."),
    ).toBeNull();
    expect(within(page).queryByRole('button', { name: 'Open Agent connections' })).toBeNull();
  });

  test('on desktop a Cloud brain shows its address, the in-app chats line and Agent connections', async () => {
    showCloudBrainOnDesktop();

    const page = await openHowToUseAs('editor');

    expect(within(page).getByTitle('cloud.example/mcp')).toBeVisible();
    expect(
      within(page).getByText("Chats inside OpenKnowledge already have this brain's skills."),
    ).toBeVisible();
    expect(within(page).getByRole('button', { name: 'Open Agent connections' })).toBeVisible();
    expect(await skillFolderNotes(page)).toMatchTextContent(
      /Global skills stay on this computer: agents connected to a Cloud brain don't get them over MCP\. Claude Code doesn't read ~\/\.agents\/skills, so link a Global skill into ~\/\.claude\/skills for Claude Code to use it\./,
    );
  });

  test.each(['openknowledge', 'openknowledge-beta', 'openknowledge-cloud'])(
    'the desktop app whose command is %s names it',
    async (command) => {
      onDesktop(command);

      const page = await openHowToUseAs('editor');

      expect(page).toMatchTextContent(
        new RegExp(`reach its skills over MCP or the ${command} command\\.`),
      );
      expect(within(page).getByText(`${command} skills list --brain <name>`)).toBeVisible();
      expect(
        within(page).getByRole('link', { name: `Setup guide for the ${command} command` }),
      ).toBeVisible();
    },
  );

  test('a brain on this device has no address to paste and sends people to Agent connections', async () => {
    onDesktop();

    const page = await openHowToUseAs('editor');

    expect(within(page).getByRole('heading', { name: 'Connect your agent' })).toBeVisible();
    expect(within(page).queryByRole('button', { name: 'Copy MCP address' })).toBeNull();
    expect(
      within(page).getByText('OpenKnowledge sets up your AI tools to reach brains on this device.'),
    ).toBeVisible();
    expect(within(page).getByText('openknowledge skills list --brain <name>')).toBeVisible();
    expect(within(page).queryByRole('button', { name: 'Copy command' })).toBeNull();
    const notes = await skillFolderNotes(page);
    expect(notes).toMatchTextContent(
      /Agents connected to a brain on this device get Global skills over MCP too\./,
    );
    expect(notes).not.toMatchTextContent(/don't get them over MCP/);
    await userEvent.keyboard('{Escape}');
    await vi.waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'About skill folders' })).toBeNull(),
    );
    expect(
      screen.getByRole('dialog', { name: "Use this brain's skills from any agent" }),
    ).toBeVisible();
    await userEvent.click(within(page).getByRole('button', { name: 'Open Agent connections' }));

    expect(openPage).toHaveBeenCalledWith('agent-connections');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
