import { cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { OkMcpWiringConfirmRequest, OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import type { McpConsentStore } from '@/lib/mcp-consent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialogBody } from './McpConsentDialogBody';
import { TooltipProvider } from './ui/tooltip';

const CLOUD_PAYLOAD: OkMcpWiringShowPayload = {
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
    rcFilesToTouch: ['~/.zshrc', '~/.zprofile'],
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

const NO_TOOLS_PAYLOAD: OkMcpWiringShowPayload = {
  ...CLOUD_PAYLOAD,
  detectedEditors: CLOUD_PAYLOAD.detectedEditors.map((e) => ({ ...e, detected: false })),
  globalSkills: [{ id: 'discovery', name: 'open-knowledge-discovery', paths: [] }],
};

const RECOMMENDED = 'Recommended: CLI and Skill';
const MCP_ROW_LABEL = 'Add the OpenKnowledge MCP server to your AI tools (optional)';
const HINT = 'mcp-consent-cli-only-hint';

function harness(snapshot: OkMcpWiringShowPayload = CLOUD_PAYLOAD) {
  const confirms: OkMcpWiringConfirmRequest[] = [];
  const store: McpConsentStore = {
    confirm: async (request) => {
      confirms.push(request);
      return { ok: true };
    },
    dismiss: () => {},
    getSnapshot: () => snapshot,
    install: () => undefined,
    signalReady: () => {},
    skip: async () => ({ ok: true }),
    subscribe: () => () => {},
  };
  return { confirms, store, snapshot };
}

async function renderCloudDialog(h = harness()) {
  renderWithI18n(
    <TooltipProvider>
      <McpConsentDialogBody
        payload={h.snapshot}
        store={h.store}
        toast={{ error: () => {}, warning: () => {}, message: () => {} }}
      />
    </TooltipProvider>,
  );
  return h;
}

function checkbox(testId: string): HTMLElement {
  return screen.getByTestId(testId);
}

function isChecked(testId: string): boolean {
  return checkbox(testId).getAttribute('aria-checked') === 'true';
}

const PATH = 'mcp-consent-path-checkbox';
const SKILL = 'mcp-consent-skill-checkbox';
const MCP = 'mcp-consent-connect-checkbox';

function staticLabelsPresent(): void {
  expect(screen.getByText(RECOMMENDED)).toBeTruthy();
  expect(screen.getByText(MCP_ROW_LABEL)).toBeTruthy();
  expect(screen.getByText('Skill')).toBeTruthy();
}

describe('Cloud first run', () => {
  beforeEach(() => {
    vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  const combinations = [true, false].flatMap((cli) =>
    [true, false].flatMap((skill) => [true, false].map((mcp) => ({ cli, skill, mcp }))),
  );

  test.each(combinations)(
    'cli=$cli skill=$skill mcp=$mcp writes exactly the selected components and keeps labels static',
    async ({ cli, skill, mcp }) => {
      const h = await renderCloudDialog();

      if (!cli) await userEvent.click(checkbox(PATH));
      if (skill) await userEvent.click(checkbox(SKILL));
      if (mcp) await userEvent.click(checkbox(MCP));

      expect(isChecked(PATH)).toBe(cli);
      expect(isChecked(SKILL)).toBe(skill);
      expect(isChecked(MCP)).toBe(mcp);
      staticLabelsPresent();
      expect(screen.queryByTestId(HINT) !== null).toBe(cli && !skill && !mcp);

      await userEvent.click(screen.getByTestId('mcp-consent-add'));
      expect(h.confirms).toEqual([
        {
          editorIds: mcp ? ['claude', 'cursor'] : [],
          pathInstall: cli,
          skills: skill ? ['discovery'] : undefined,
        },
      ]);
    },
  );

  test('the CLI-only hint follows the selection without reselecting anything or blocking Finish', async () => {
    const h = await renderCloudDialog();

    expect(screen.getByTestId(HINT)).toBeTruthy();
    await userEvent.click(checkbox(SKILL));
    expect(screen.queryByTestId(HINT)).toBeNull();
    await userEvent.click(checkbox(SKILL));
    expect(screen.getByTestId(HINT)).toBeTruthy();
    await userEvent.click(checkbox(MCP));
    expect(screen.queryByTestId(HINT)).toBeNull();
    await userEvent.click(checkbox(MCP));
    expect(screen.getByTestId(HINT)).toBeTruthy();

    await userEvent.click(checkbox(PATH));
    expect(screen.queryByTestId(HINT)).toBeNull();
    await userEvent.click(checkbox(PATH));
    expect(screen.getByTestId(HINT)).toBeTruthy();
    expect(isChecked(SKILL)).toBe(false);
    expect(isChecked(MCP)).toBe(false);

    expect(screen.getByTestId('mcp-consent-add').hasAttribute('disabled')).toBe(false);
    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    expect(h.confirms).toEqual([{ editorIds: [], pathInstall: true, skills: undefined }]);
  });

  test('with no AI tools detected only the terminal row is actionable and nothing else is written', async () => {
    const h = await renderCloudDialog(harness(NO_TOOLS_PAYLOAD));

    expect(checkbox(PATH).getAttribute('aria-disabled')).not.toBe('true');
    expect(checkbox(SKILL).getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByTestId(MCP)).toBeNull();

    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    expect(h.confirms).toEqual([{ editorIds: [], pathInstall: true, skills: undefined }]);
  });

  test('where the installer owns PATH, the terminal command reads as set up', async () => {
    await renderCloudDialog(
      harness({
        ...CLOUD_PAYLOAD,
        pathInstall: {
          ...CLOUD_PAYLOAD.pathInstall,
          shellDetected: false,
          rcFilesToTouch: [],
          alreadyInstalled: true,
        },
      }),
    );

    expect(screen.getByTestId('mcp-consent-path-status').textContent).toContain(
      'openknowledge-cloud',
    );
  });

  test('no first-run copy says Mac', async () => {
    await renderCloudDialog();
    const dialog = screen.getByRole('alertdialog');
    expect(dialog.textContent).not.toMatch(/\bMac\b/);
    expect(dialog.textContent).toContain('this computer');
  });
});
