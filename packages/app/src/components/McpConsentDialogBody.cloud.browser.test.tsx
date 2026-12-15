import { cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkMcpWiringConfirmRequest, OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import type { McpConsentStore } from '@/lib/mcp-consent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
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
      name: 'open-knowledge-discovery',
      paths: ['~/.claude/skills/open-knowledge-discovery'],
    },
  ],
};

const PATH = 'mcp-consent-path-checkbox';
const SKILL = 'mcp-consent-skill-checkbox';
const MCP = 'mcp-consent-connect-checkbox';
const RESTART = 'mcp-consent-restart-hint';
const HINT = 'mcp-consent-cli-only-hint';

function renderCloudSetup(payload: OkMcpWiringShowPayload = PAYLOAD) {
  const confirms: OkMcpWiringConfirmRequest[] = [];
  const store: McpConsentStore = {
    confirm: async (request) => {
      confirms.push(request);
      return { ok: true };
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
  cleanup();
  delete (window as unknown as { okDesktop?: unknown }).okDesktop;
});

test('Cloud first run leaves the MCP and Skill boxes unticked, and Finish setup writes neither', async () => {
  const confirms = renderCloudSetup();

  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  expect(screen.getByTestId(HINT)).toBeVisible();
  expect(screen.queryByTestId(RESTART)).toBeNull();

  await userEvent.click(screen.getByTestId('mcp-consent-add'));
  await waitFor(() =>
    expect(confirms).toEqual([{ editorIds: [], pathInstall: true, skills: undefined }]),
  );
});

test('setup the user reopens starts with the terminal command, MCP and Skill ticked, and shows no CLI-only hint once MCP and Skill are unticked', async () => {
  renderCloudSetup({ ...PAYLOAD, origin: 'reconfigure' });

  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).toBeChecked();
  expect(screen.getByTestId(SKILL)).toBeChecked();

  await userEvent.click(screen.getByTestId(MCP));
  await userEvent.click(screen.getByTestId(SKILL));
  expect(screen.getByTestId(PATH)).toBeChecked();
  expect(screen.getByTestId(MCP)).not.toBeChecked();
  expect(screen.getByTestId(SKILL)).not.toBeChecked();
  expect(screen.queryByTestId(HINT)).toBeNull();
});

test('the Cloud MCP row names the detected AI tools and not an undetected one', () => {
  renderCloudSetup();

  const row = screen.getByTestId(MCP).closest('label')?.textContent;
  expect(row).toContain('Claude');
  expect(row).toContain('Cursor');
  expect(row).not.toContain('Codex');
});

test('ticking MCP and Skill writes both, and the restart line appears once either is ticked', async () => {
  const confirms = renderCloudSetup();

  await userEvent.click(screen.getByTestId(SKILL));
  expect(screen.getByTestId(RESTART)).toBeVisible();
  expect(screen.getByTestId(RESTART).closest('[role="status"]')).not.toBeNull();
  await userEvent.click(screen.getByTestId(SKILL));
  expect(screen.queryByTestId(RESTART)).toBeNull();
  await userEvent.click(screen.getByTestId(MCP));
  expect(screen.getByTestId(RESTART)).toBeVisible();
  await userEvent.click(screen.getByTestId(SKILL));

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

    expect(screen.getByTestId(MCP)).not.toBeChecked();
    expect(screen.getByTestId(SKILL)).not.toBeChecked();
    expect(screen.queryByTestId(HINT)).toBeNull();

    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    await waitFor(() =>
      expect(confirms).toEqual([{ editorIds: [], pathInstall: undefined, skills: undefined }]),
    );
  },
);
