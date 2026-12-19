import { cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkMcpWiringConfirmRequest, OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import type { McpConsentStore } from '@/lib/mcp-consent-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { BaseToaster } from './ui/base-toast';
import { TooltipProvider } from './ui/tooltip';

const PAYLOAD: OkMcpWiringShowPayload = {
  origin: 'first-run',
  detectedEditors: [
    {
      id: 'claude',
      label: 'Claude',
      detected: true,
      willReplace: false,
      configPath: '~/.claude.json',
      entryLocator: 'mcpServers.openknowledge-cloud',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      detected: true,
      willReplace: false,
      configPath: '~/.cursor/mcp.json',
      entryLocator: 'mcpServers.openknowledge-cloud',
    },
    {
      id: 'codex',
      label: 'Codex',
      detected: false,
      willReplace: false,
      configPath: '~/.codex/config.toml',
      entryLocator: '[mcp_servers.openknowledge-cloud]',
    },
  ],
  pathInstall: {
    commandName: 'openknowledge-cloud',
    shellDetected: true,
    rcFilesToTouch: ['~/.zshrc'],
    alreadyInstalled: false,
  },
  globalSkills: [
    {
      id: 'discovery',
      installed: false,
      skipped: [],
      name: 'open-knowledge-discovery',
      paths: ['~/.claude/skills/open-knowledge-discovery'],
    },
  ],
};

const PATH = 'mcp-consent-path-checkbox';
const SKILL = 'mcp-consent-skill-checkbox';
const MCP = 'mcp-consent-connect-checkbox';

function renderCloudSetup(payload: OkMcpWiringShowPayload = PAYLOAD, refusals: string[] = []) {
  const confirms: OkMcpWiringConfirmRequest[] = [];
  const store: McpConsentStore = {
    confirm: async (request) => {
      confirms.push(request);
      const error = refusals.shift();
      return error === undefined ? { ok: true } : { ok: false, error };
    },
    dismiss: () => {},
    getSnapshot: () => payload,
    install: () => undefined,
    signalReady: () => {},
    skip: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
  renderWithI18n(
    <TooltipProvider>
      <McpConsentDialogBody
        payload={payload}
        store={store}
        toast={{ error: () => {}, warning: () => {}, message: () => {} }}
      />
    </TooltipProvider>,
  );
  return confirms;
}

beforeEach(() => {
  (window as unknown as { okDesktop: unknown }).okDesktop = { config: { mcpLauncher: 'cloud' } };
});

afterEach(() => {
  toast.clearAll();
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
});

test('Cloud first run leaves the MCP box unticked and the Skill ticked, and Finish setup writes the skill but no MCP entry', async () => {
  const confirms = renderCloudSetup();

  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId('mcp-consent-add'));
  await waitFor(() =>
    expect(confirms).toEqual([{ editorIds: [], pathInstall: true, skills: ['discovery'] }]),
  );
});

test('reopening setup without an installed Skill starts unchecked and allows installing it', async () => {
  const confirms = renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });
  const skill = page.getByTestId(SKILL);
  expect(skill.element()).not.toBeChecked();
  await skill.click();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([
    { editorIds: ['claude', 'cursor'], pathInstall: true, skills: ['discovery'] },
  ]);
});

test('reopening setup without an installed Skill and finishing for another option leaves the Skill alone', async () => {
  const confirms = renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });

  await userEvent.click(screen.getByTestId(MCP));
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([{ editorIds: [], pathInstall: true, skills: undefined }]);
});

test('unticking the Skill after a refused Finish that ticked it asks to remove it', async () => {
  const confirms = renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' }, ['MCP write failed']);

  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();
  await expect.element(page.getByTestId(SKILL)).toBeEnabled();
  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms.map((request) => request.skills)).toEqual([['discovery'], []]);
});

test('reopening setup with the Skill installed allows explicitly removing it', async () => {
  const confirms = renderCloudSetup({
    ...PAYLOAD,
    origin: 'reconfigure',
    globalSkills: PAYLOAD.globalSkills.map((skill) => ({ ...skill, installed: true })),
  });

  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId(MCP));
  await userEvent.click(screen.getByTestId(SKILL));
  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  await page.getByTestId('mcp-consent-add').click();
  expect(confirms).toEqual([{ editorIds: [], pathInstall: true, skills: [] }]);
});

test('an unticked Finish that leaves edited copies in place names each folder as a path in a notice', async () => {
  const kept = ['~/.claude/skills/open-knowledge-discovery', '~/.agents/skills/openknowledge'];
  const payload: OkMcpWiringShowPayload = {
    ...PAYLOAD,
    origin: 'reconfigure',
    globalSkills: PAYLOAD.globalSkills.map((skill) => ({ ...skill, installed: true })),
  };
  const store: McpConsentStore = {
    confirm: async () => ({ ok: true, skillCopiesKept: kept }),
    dismiss: () => {},
    getSnapshot: () => payload,
    install: () => undefined,
    signalReady: () => {},
    skip: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
  renderWithI18n(
    <TooltipProvider>
      <McpConsentDialogBody payload={payload} store={store} />
      <BaseToaster />
    </TooltipProvider>,
  );

  await userEvent.click(screen.getByTestId(SKILL));
  await page.getByTestId('mcp-consent-add').click();

  const notices = within(screen.getByRole('region', { name: 'Notifications', hidden: true }));
  expect(
    await notices.findByText(
      'This skill was edited or installed by another OpenKnowledge app, so OpenKnowledge left it in place. Delete its folder yourself if you no longer want it.',
    ),
  ).toBeVisible();
  for (const folder of kept) {
    const path = notices.getByText(folder);
    expect(path).toBeVisible();
    expect(path.closest('code')).not.toBeNull();
  }
});

test('the Cloud MCP row names the detected AI tools and not an undetected one', () => {
  renderCloudSetup();

  const names = within(screen.getByTestId('mcp-consent-connect-agents'))
    .getAllByRole('img')
    .map((icon) => icon.getAttribute('aria-label'));
  expect(names).toEqual(['Claude', 'Cursor']);
});

test('ticking MCP beside the ticked Skill writes both', async () => {
  const confirms = renderCloudSetup();

  await userEvent.click(screen.getByTestId(MCP));
  expect(screen.getByTestId(MCP)).toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId('mcp-consent-add'));
  await waitFor(() =>
    expect(confirms).toEqual([
      { editorIds: ['claude', 'cursor'], pathInstall: true, skills: ['discovery'] },
    ]),
  );
});

test.each([
  { case: 'no shell to add it to', shellDetected: false, alreadyInstalled: false },
  { case: 'it already installed', shellDetected: false, alreadyInstalled: true },
  { case: 'it already on PATH', shellDetected: true, alreadyInstalled: true },
])(
  'with the terminal command not actionable ($case), Finish setup with nothing ticked writes nothing',
  async ({ shellDetected, alreadyInstalled }) => {
    const confirms = renderCloudSetup({
      ...PAYLOAD,
      pathInstall: { ...PAYLOAD.pathInstall, shellDetected, alreadyInstalled },
    });

    await userEvent.click(screen.getByTestId(SKILL));
    expect(screen.getByTestId(MCP)).not.toBeChecked();
    expect(screen.getByTestId(SKILL)).not.toBeChecked();

    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    await waitFor(() =>
      expect(confirms).toEqual([{ editorIds: [], pathInstall: undefined, skills: [] }]),
    );
  },
);
