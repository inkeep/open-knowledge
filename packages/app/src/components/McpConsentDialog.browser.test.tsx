import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type { OkMcpWiringResult, OkMcpWiringShowPayload } from '@/lib/desktop-bridge-types';
import {
  createMcpConsentStore,
  type McpConsentStore,
  mcpConsentStore,
} from '@/lib/mcp-consent-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { McpConsentDialog } from './McpConsentDialog';
import { McpConsentDialogBody, type ToastImpl } from './McpConsentDialogBody';
import { TooltipProvider } from './ui/tooltip';

const DISCOVERY_SKILL = {
  id: 'discovery',
  installed: false,
  skipped: [],
  name: 'open-knowledge-discovery',
  paths: ['~/.agents/skills/open-knowledge-discovery', '~/.claude/skills/open-knowledge-discovery'],
};

const payload: OkMcpWiringShowPayload = {
  origin: 'first-run',
  detectedEditors: [
    {
      id: 'claude',
      label: 'Claude',
      detected: true,
      willReplace: true,
      configPath: '~/.claude.json',
      entryLocator: 'mcpServers.openknowledge',
    },
    {
      id: 'cursor',
      label: 'Cursor',
      detected: true,
      willReplace: false,
      configPath: '~/.cursor/mcp.json',
      entryLocator: 'mcpServers.openknowledge',
    },
    {
      id: 'codex',
      label: 'Codex',
      detected: false,
      willReplace: false,
      configPath: '~/.codex/config.toml',
      entryLocator: '[mcp_servers.openknowledge]',
    },
  ],
  pathInstall: {
    shellDetected: true,
    rcFilesToTouch: ['~/.zshrc', '~/.config/fish/conf.d/openknowledge.fish'],
    alreadyInstalled: false,
  },
  globalSkills: [DISCOVERY_SKILL],
};

const noneDetectedPayload: OkMcpWiringShowPayload = {
  origin: 'first-run',
  detectedEditors: [
    {
      id: 'codex',
      label: 'Codex',
      detected: false,
      willReplace: false,
      configPath: '~/.codex/config.toml',
      entryLocator: '[mcp_servers.openknowledge]',
    },
  ],
  pathInstall: payload.pathInstall,
  globalSkills: [{ ...DISCOVERY_SKILL, paths: [] }],
};

interface RecordedConfirm {
  editorIds: readonly string[];
  pathInstall: boolean | undefined;
  skills: readonly string[] | undefined;
}

function makeHarness({
  confirmResult = async () => ({ ok: true as const }),
  skipResult = async () => ({ ok: true as const }),
  snapshot = payload,
}: {
  confirmResult?: (editorIds: readonly string[]) => Promise<OkMcpWiringResult>;
  skipResult?: () => Promise<OkMcpWiringResult>;
  snapshot?: OkMcpWiringShowPayload;
} = {}) {
  const confirmCalls: RecordedConfirm[] = [];
  const skipCalls: string[] = [];
  const dismissCalls: string[] = [];
  const toastErrors: string[] = [];
  const toastErrorOptions: Array<{ duration?: number } | undefined> = [];
  const toastMessages: string[] = [];
  const store: McpConsentStore = {
    confirm: async (request) => {
      confirmCalls.push({
        editorIds: [...request.editorIds],
        pathInstall: request.pathInstall,
        skills: request.skills ? [...request.skills] : request.skills,
      });
      return confirmResult(request.editorIds);
    },
    dismiss: () => {
      dismissCalls.push('dismiss');
    },
    getSnapshot: () => snapshot,
    install: () => undefined,
    signalReady: () => {},
    skip: async () => {
      skipCalls.push('skip');
      return skipResult();
    },
    subscribe: () => () => {},
  };
  const toast: ToastImpl = {
    error: (message, options) => {
      toastErrors.push(message);
      toastErrorOptions.push(options);
    },
    warning: (message) => toastMessages.push(message),
    message: (message) => toastMessages.push(message),
  };
  return {
    confirmCalls,
    skipCalls,
    dismissCalls,
    store,
    toast,
    toastErrors,
    toastErrorOptions,
    toastMessages,
    snapshot,
  };
}

function allReplacingHarness() {
  return makeHarness({
    snapshot: {
      ...payload,
      detectedEditors: payload.detectedEditors.map((e) => ({ ...e, willReplace: e.detected })),
    },
  });
}

async function tick(testId: string) {
  await userEvent.click(screen.getByTestId(testId));
}

const SETTINGS_POINTER = 'This can be configured in Settings > Agent connections';

function agentNames() {
  return within(screen.getByTestId('mcp-consent-connect-agents'))
    .getAllByRole('img')
    .map((icon) => icon.getAttribute('aria-label'));
}

async function renderDialog(harness = makeHarness()) {
  renderWithI18n(
    <TooltipProvider>
      <McpConsentDialogBody
        payload={harness.snapshot}
        store={harness.store}
        toast={harness.toast}
      />
    </TooltipProvider>,
  );
  return harness;
}

describe('McpConsentDialog mount', () => {
  test('a window claims the first-launch dialog only once it mounts the dialog', async () => {
    const signalReady = vi.fn();
    const uninstall = mcpConsentStore.install({
      bridge: { mcpWiring: { onShow: () => () => {}, signalReady } } as never,
    });
    try {
      expect(signalReady).not.toHaveBeenCalled();
      renderWithI18n(<McpConsentDialog />);
      expect(signalReady).toHaveBeenCalledTimes(1);
    } finally {
      uninstall?.();
    }
  });
});

describe('McpConsentDialog AI-tools decision', () => {
  afterEach(() => cleanup());

  test('Cloud onboarding names its channel command', async () => {
    await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          pathInstall: {
            ...payload.pathInstall,
            commandName: 'openknowledge-cloud',
            alreadyInstalled: false,
          },
        },
      }),
    );
    expect(
      screen.getByText('openknowledge-cloud', { selector: 'code.inline-code.text-1sm\\!' }),
    ).toBeTruthy();
    expect(screen.queryByText('openknowledge-cloud init')).toBeNull();
  });

  test('the MCP row names every tool in the write set without opening anything', async () => {
    await renderDialog();

    expect(agentNames()).toEqual(['Claude', 'Cursor']);
  });

  test('tools that share a brand mark share one icon named for all of them', async () => {
    await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          detectedEditors: [
            ...payload.detectedEditors,
            {
              id: 'claude-desktop',
              label: 'Claude Desktop',
              detected: true,
              willReplace: false,
              configPath: '~/Library/Application Support/Claude/claude_desktop_config.json',
              entryLocator: 'mcpServers.openknowledge',
            },
          ],
        },
      }),
    );

    expect(agentNames()).toEqual(['Claude and Claude Desktop', 'Cursor']);

    await userEvent.hover(
      within(screen.getByTestId('mcp-consent-connect-agents')).getByRole('img', {
        name: 'Claude and Claude Desktop',
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('tooltip').textContent).toBe('Claude and Claude Desktop'),
    );
  });

  test('on first run the MCP box starts unticked while the Skill and the terminal command start ticked', async () => {
    await renderDialog();

    expect(screen.getByRole('alertdialog', { name: /Let's get set up/ })).toBeTruthy();
    expect(screen.getByTestId('mcp-consent-connect-checkbox').getAttribute('aria-checked')).toBe(
      'false',
    );
    for (const id of ['mcp-consent-skill-checkbox', 'mcp-consent-path-checkbox']) {
      expect(screen.getByTestId(id).getAttribute('aria-checked')).toBe('true');
    }
    expect(screen.queryByTestId('mcp-consent-connect-replace-warning')).toBeNull();
  });

  test('under the AI tools section the Skill card comes before the MCP card', async () => {
    await renderDialog();

    const skill = screen.getByTestId('mcp-consent-skill-checkbox');
    const mcp = screen.getByTestId('mcp-consent-connect-checkbox');
    expect(skill.compareDocumentPosition(mcp) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  test.each([
    [
      'Learn more about the CLI command',
      'Gives any agent on your computer the ability to manage and use OpenKnowledge brains via CLI, from any harness or agent app.',
    ],
    [
      'Learn more about the Skill',
      'Gives any agent on your computer guidance on how to set up, use, and best leverage OpenKnowledge brains.',
    ],
    [
      'Learn more about the MCP server',
      'Registers the OpenKnowledge MCP in the agent apps and harnesses found on your computer.',
    ],
  ])(
    'the "%s" button opens a popover of the same name saying what its card does',
    async (name, summary) => {
      await renderDialog();

      const learnMore = page.getByRole('button', { name, exact: true });
      await expect.element(learnMore).toHaveTextContent('Learn more');
      await learnMore.click();

      const popover = page.getByRole('dialog', { name, exact: true });
      await expect.element(popover).toBeVisible();
      await expect.element(popover).toMatchTextContent(summary);
    },
  );

  test('consent integrity: ticking the row shows the overwrite warning without expanding anything', async () => {
    await renderDialog();
    await tick('mcp-consent-connect-checkbox');

    expect(screen.queryByTestId('mcp-consent-connect-details')).toBeNull();
    const warning = screen.getByTestId('mcp-consent-connect-replace-warning').textContent ?? '';
    expect(warning).toContain('Claude');
    expect(warning).not.toContain('Cursor');
  });

  test('when every tool is a replacement, the warning does not repeat the list', async () => {
    await renderDialog(allReplacingHarness());
    await tick('mcp-consent-connect-checkbox');

    const warning = screen.getByTestId('mcp-consent-connect-replace-warning').textContent ?? '';
    expect(warning).not.toContain('Claude');
    expect(warning).not.toContain('Cursor');
    expect(screen.getByRole('checkbox', { name: /Claude/ })).toBe(
      screen.getByTestId('mcp-consent-connect-checkbox'),
    );
  });

  test('a partial replacement still names its subset', async () => {
    await renderDialog();
    await tick('mcp-consent-connect-checkbox');

    const warning = screen.getByTestId('mcp-consent-connect-replace-warning').textContent ?? '';
    expect(warning).toContain('Claude');
    expect(warning).not.toContain('Cursor');
  });

  test('the row shows one named icon per detected tool, whether or not it is ticked', async () => {
    await renderDialog(allReplacingHarness());

    expect(agentNames()).toEqual(['Claude', 'Cursor']);
    expect(screen.queryByTestId('mcp-consent-connect-replace-warning')).toBeNull();

    await tick('mcp-consent-connect-checkbox');

    expect(screen.getByTestId('mcp-consent-connect-replace-warning')).toBeTruthy();
    expect(agentNames()).toEqual(['Claude', 'Cursor']);
  });

  test('hovering a tool icon shows its name', async () => {
    await renderDialog();
    const cursor = within(screen.getByTestId('mcp-consent-connect-agents')).getByRole('img', {
      name: 'Cursor',
    });

    await userEvent.hover(cursor);

    await waitFor(() => expect(screen.getByRole('tooltip').textContent).toBe('Cursor'));
  });

  test('no overwrite warning when nothing will be replaced', async () => {
    await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          detectedEditors: payload.detectedEditors.map((e) => ({ ...e, willReplace: false })),
        },
      }),
    );
    await tick('mcp-consent-connect-checkbox');
    expect(screen.queryByTestId('mcp-consent-connect-replace-warning')).toBeNull();
  });

  test("each row's disclosure names the exact files that row writes", async () => {
    await renderDialog();

    expect(screen.queryByTestId('mcp-consent-connect-details')).toBeNull();
    await userEvent.click(screen.getByTestId('mcp-consent-connect-info'));
    const mcpDetails = await screen.findByTestId('mcp-consent-connect-details');
    const mcpText = mcpDetails.textContent ?? '';
    expect(mcpText).toContain('Claude');
    expect(mcpText).toContain('~/.claude.json');
    expect(mcpText).toContain('~/.cursor/mcp.json');
    expect(mcpText).not.toContain('Codex');

    await userEvent.keyboard('{Escape}');

    await userEvent.click(screen.getByTestId('mcp-consent-skill-info'));
    const skillDetails = await screen.findByTestId('mcp-consent-skill-details');
    const skillText = skillDetails.textContent ?? '';
    expect(skillText).toContain('~/.agents/skills/open-knowledge-discovery');
    expect(skillText).toContain('~/.claude/skills/open-knowledge-discovery');
  });

  test.for([
    { scenario: 'another tool can install the Skill', paths: ['~/.agents/skills/openknowledge'] },
    { scenario: 'every folder is skipped', paths: [] },
  ])('Learn more explains each skipped Skill folder when $scenario', async ({ paths }) => {
    const harness = await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          globalSkills: [
            {
              id: 'discovery',
              name: 'openknowledge',
              installed: false,
              paths,
              skipped: [
                { root: '~/.claude/skills', reason: 'name-taken' },
                { root: '~/.gemini/config/skills', reason: 'folder-linked' },
              ],
            },
          ],
        },
      }),
    );
    const skill = page.getByTestId('mcp-consent-skill-checkbox');
    expect(skill.element().getAttribute('aria-checked')).toBe(String(paths.length > 0));
    await page.getByRole('button', { name: 'Learn more about the Skill' }).click();
    const details = page.getByRole('dialog', { name: 'Learn more about the Skill', exact: true });
    await expect.element(details).toBeVisible();
    expect(details.element().textContent).toContain(
      'Something else named openknowledge is already in ~/.claude/skills.',
    );
    expect(details.element().textContent).toContain(
      'Setup skips ~/.gemini/config/skills because a link points outside the folder OpenKnowledge manages.',
    );
    if (paths.length > 0)
      expect(details.element().textContent).toContain('~/.agents/skills/openknowledge');
    else expect(details.element().textContent).not.toContain('Adds these folders');
    await userEvent.keyboard('{Escape}');
    await expect.element(details).not.toBeInTheDocument();
    await page.getByTestId('mcp-consent-add').click();
    expect(harness.confirmCalls).toEqual([
      { editorIds: [], pathInstall: true, skills: paths.length > 0 ? ['discovery'] : undefined },
    ]);
  });

  test('opening a disclosure does not toggle the row it sits in', async () => {
    await renderDialog();

    await userEvent.click(screen.getByTestId('mcp-consent-connect-info'));

    expect(screen.getByTestId('mcp-consent-connect-checkbox').getAttribute('aria-checked')).toBe(
      'false',
    );
  });

  test("the null-configPath fallback renders in the row's disclosure", async () => {
    await renderDialog(
      makeHarness({
        snapshot: {
          detectedEditors: [
            {
              id: 'claude-desktop',
              label: 'Claude Desktop',
              detected: true,
              willReplace: false,
              configPath: null,
              entryLocator: 'mcpServers.openknowledge',
            },
          ],
          pathInstall: { shellDetected: false, rcFilesToTouch: [], alreadyInstalled: false },
          globalSkills: [],
        },
      }),
    );

    await userEvent.click(screen.getByTestId('mcp-consent-connect-info'));
    const details = await screen.findByTestId('mcp-consent-connect-details');
    expect(details.textContent).toContain('unavailable on this platform');
  });

  test('with every row ticked, Finish sends every detected tool, the offered skill bundles and the PATH grant', async () => {
    const harness = await renderDialog();

    await tick('mcp-consent-connect-checkbox');
    expect(screen.getByTestId('mcp-consent-skill-checkbox').getAttribute('aria-checked')).toBe(
      'true',
    );
    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: ['claude', 'cursor'], pathInstall: true, skills: ['discovery'] },
      ]);
    });
  });

  test('Finish with the defaults adds the terminal command and the skill, connects no tool, and points at Settings', async () => {
    const harness = await renderDialog();

    await tick('mcp-consent-add');

    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: true, skills: ['discovery'] },
      ]);
    });
    expect(harness.toastMessages).toEqual([SETTINGS_POINTER]);
  });

  test('connecting does not fire the Settings pointer toast', async () => {
    const harness = await renderDialog();
    await tick('mcp-consent-connect-checkbox');
    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls.length).toBe(1);
    });
    expect(harness.toastMessages).toEqual([]);
  });

  test('no skills offered: no skill row, and confirm sends no skill decision', async () => {
    const harness = await renderDialog(makeHarness({ snapshot: { ...payload, globalSkills: [] } }));

    expect(screen.queryByTestId('mcp-consent-skill-checkbox')).toBeNull();

    await tick('mcp-consent-connect-checkbox');
    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: ['claude', 'cursor'], pathInstall: true, skills: undefined },
      ]);
    });
  });

  test('the overwrite warning disappears when the box is unchecked again', async () => {
    await renderDialog();
    await tick('mcp-consent-connect-checkbox');
    expect(screen.getByTestId('mcp-consent-connect-replace-warning')).toBeTruthy();
    await tick('mcp-consent-connect-checkbox');
    expect(screen.queryByTestId('mcp-consent-connect-replace-warning')).toBeNull();
  });

  test('a destination but no detected tool: the skill row and the note both show', async () => {
    await renderDialog(
      makeHarness({ snapshot: { ...noneDetectedPayload, globalSkills: [DISCOVERY_SKILL] } }),
    );

    expect(screen.queryByTestId('mcp-consent-connect-checkbox')).toBeNull();
    expect(screen.getByTestId('mcp-consent-skill-checkbox')).toBeTruthy();
    const note = screen.getByTestId('mcp-consent-no-tools').textContent ?? '';
    expect(note).toContain('No AI tools detected');
    expect(note).toContain('Settings > Agent connections.');
    expect(note).not.toContain('AI tools & CLI');
  });

  test('a destination but no detected tool: the ticked skill row sends the skill', async () => {
    const harness = await renderDialog(
      makeHarness({ snapshot: { ...noneDetectedPayload, globalSkills: [DISCOVERY_SKILL] } }),
    );

    expect(screen.getByTestId('mcp-consent-skill-checkbox').getAttribute('aria-checked')).toBe(
      'true',
    );
    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: true, skills: ['discovery'] },
      ]);
    });
  });

  test('neither tools nor skills: the section is absent, and confirm is empty', async () => {
    const harness = await renderDialog(
      makeHarness({ snapshot: { ...noneDetectedPayload, globalSkills: [] } }),
    );

    expect(screen.queryByTestId('mcp-consent-connect-checkbox')).toBeNull();
    expect(screen.queryByTestId('mcp-consent-skill-checkbox')).toBeNull();
    expect(screen.queryByTestId('mcp-consent-no-tools')).toBeNull();

    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: true, skills: undefined },
      ]);
    });
  });

  test('Finish setup stays enabled with nothing selected, since it always records a decision', async () => {
    await renderDialog();
    const add = screen.getByTestId('mcp-consent-add') as HTMLButtonElement;
    expect(add.getAttribute('aria-disabled')).toBe('false');
    expect(add.textContent).toBe('Finish setup');
  });

  test('failed Continue resets busy state, reports the error, and allows retry', async () => {
    const first = Promise.withResolvers<OkMcpWiringResult>();
    const second = Promise.withResolvers<OkMcpWiringResult>();
    const outcomes = [first, second];
    const harness = makeHarness({
      confirmResult: async () => outcomes.shift()?.promise ?? { ok: true },
    });
    await renderDialog(harness);

    const add = screen.getByTestId('mcp-consent-add') as HTMLButtonElement;

    await userEvent.click(add);
    expect(add.getAttribute('aria-disabled')).toBe('true');
    expect(add.textContent).toBe('Working');

    first.resolve({ ok: false, error: 'Could not write Claude config' });
    await waitFor(() => {
      expect(add.getAttribute('aria-disabled')).toBe('false');
    });

    expect(add.textContent).toBe('Finish setup');
    expect(harness.toastErrors).toEqual(['Could not write Claude config']);

    await userEvent.click(add);
    second.resolve({ ok: false, error: 'Still unwritable' });
    await waitFor(() => {
      expect(harness.confirmCalls.length).toBe(2);
    });
  });
});

describe('McpConsentDialog PATH consent row', () => {
  afterEach(() => {
    cleanup();
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test('starts ticked, names the files it touches, and can be unticked', async () => {
    await renderDialog();

    const checkbox = screen.getByTestId('mcp-consent-path-checkbox');
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
    expect(checkbox.getAttribute('aria-disabled')).not.toBe('true');
    expect(screen.queryByTestId('mcp-consent-path-status')).toBeNull();
    await userEvent.click(screen.getByTestId('mcp-consent-path-info'));
    const status = await screen.findByTestId('mcp-consent-path-status');
    const text = status.textContent ?? '';
    expect(text).toContain('~/.zshrc');
    expect(text).toContain('~/.config/fish/conf.d/openknowledge.fish');
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByTestId('mcp-consent-path-status')).toBeNull());

    await userEvent.click(checkbox);
    expect(checkbox.getAttribute('aria-checked')).toBe('false');
  });

  test('names the Beta command throughout the row in a Beta window', async () => {
    (window as unknown as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: true },
      cliCommandName: 'openknowledge-beta',
    };
    await renderDialog();

    const checkbox = screen.getByTestId('mcp-consent-path-checkbox');
    const row = checkbox.closest('label')?.textContent ?? '';
    expect(row).toContain('Add the openknowledge-beta CLI command to your terminal');
    expect(row).not.toMatch(/\bopenknowledge\b(?!-beta)/);
  });

  test('unticking the toggle sends pathInstall:false on Finish', async () => {
    const harness = await renderDialog();

    await tick('mcp-consent-path-checkbox');
    await tick('mcp-consent-add');

    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: false, skills: ['discovery'] },
      ]);
    });
  });

  test('alreadyInstalled names the Beta command in a Beta window', async () => {
    (window as unknown as { okDesktop?: unknown }).okDesktop = {
      config: { ptyAvailable: false },
      cliCommandName: 'openknowledge-beta',
    };
    await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          pathInstall: { ...payload.pathInstall, alreadyInstalled: true },
        },
      }),
    );

    expect(screen.getByTestId('mcp-consent-path-status').textContent).toBe(
      'Already set up — openknowledge-beta is available in your terminal',
    );
  });

  test('alreadyInstalled renders an informational row and solicits no decision', async () => {
    const harness = await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          pathInstall: { ...payload.pathInstall, alreadyInstalled: true },
        },
      }),
    );

    const checkbox = screen.getByTestId('mcp-consent-path-checkbox');
    expect(checkbox.getAttribute('aria-checked')).toBe('true');
    expect(checkbox.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByTestId('mcp-consent-path-status').textContent).toBe(
      'Already set up — openknowledge is available in your terminal',
    );

    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: undefined, skills: ['discovery'] },
      ]);
    });
  });

  test('shellDetected:false hides the row entirely and sends no PATH decision', async () => {
    const harness = await renderDialog(
      makeHarness({
        snapshot: {
          ...payload,
          pathInstall: { shellDetected: false, rcFilesToTouch: [], alreadyInstalled: false },
        },
      }),
    );

    expect(screen.queryByTestId('mcp-consent-path-checkbox')).toBeNull();

    await tick('mcp-consent-add');
    await waitFor(() => {
      expect(harness.confirmCalls).toEqual([
        { editorIds: [], pathInstall: undefined, skills: ['discovery'] },
      ]);
    });
  });
});

describe('McpConsentDialog dismissal', () => {
  afterEach(() => cleanup());

  test('Escape skips without recording any decision and points at Settings', async () => {
    const harness = await renderDialog();

    await userEvent.keyboard('{Escape}');

    await waitFor(() => {
      expect(harness.skipCalls).toEqual(['skip']);
    });
    expect(harness.confirmCalls).toEqual([]);
    expect(harness.toastMessages).toEqual([SETTINGS_POINTER]);
  });

  test('failed skip resets busy state and reports the error', async () => {
    const first = Promise.withResolvers<OkMcpWiringResult>();
    const harness = makeHarness({ skipResult: async () => first.promise });
    await renderDialog(harness);

    await userEvent.keyboard('{Escape}');
    const add = screen.getByTestId('mcp-consent-add') as HTMLButtonElement;
    await waitFor(() => {
      expect(add.getAttribute('aria-disabled')).toBe('true');
    });

    first.resolve({ ok: false, error: 'Could not write marker' });
    await waitFor(() => {
      expect(add.getAttribute('aria-disabled')).toBe('false');
    });
    expect(harness.toastErrors).toEqual(['Could not write marker']);
  });

  test('opens with focus on Skip, so the focus trap is live', async () => {
    await renderDialog();

    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByTestId('mcp-consent-skip'));
    });
  });

  test('Skip for now records no decision, unlike an all-unchecked Finish', async () => {
    const harness = await renderDialog();

    await userEvent.click(screen.getByTestId('mcp-consent-skip'));

    await waitFor(() => {
      expect(harness.skipCalls).toEqual(['skip']);
    });
    expect(harness.confirmCalls).toEqual([]);
    expect(harness.toastMessages).toEqual([SETTINGS_POINTER]);
  });

  test('Finish after toggling every row twice records the same choice as the defaults', async () => {
    const harness = await renderDialog();

    for (const id of [
      'mcp-consent-connect-checkbox',
      'mcp-consent-skill-checkbox',
      'mcp-consent-path-checkbox',
    ]) {
      await tick(id);
      await tick(id);
    }
    await tick('mcp-consent-add');

    await waitFor(() => {
      expect(harness.confirmCalls).toHaveLength(1);
    });
    expect(harness.confirmCalls[0]).toEqual({
      editorIds: [],
      pathInstall: true,
      skills: ['discovery'],
    });
    expect(harness.skipCalls).toEqual([]);
  });
});

describe('McpConsentDialog surface by origin', () => {
  afterEach(() => cleanup());

  const reconfigureHarness = () => makeHarness({ snapshot: { ...payload, origin: 'reconfigure' } });

  async function clickOutside() {
    await page.elementLocator(document.body).click({ position: { x: 4, y: 4 } });
  }

  test('first-run is an alertdialog that an outside click cannot dismiss', async () => {
    const harness = await renderDialog();

    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();

    await clickOutside();

    expect(harness.skipCalls).toEqual([]);
    expect(harness.confirmCalls).toEqual([]);
  });

  test('a user-opened one is an ordinary dialog with a close X', async () => {
    await renderDialog(reconfigureHarness());

    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
  });

  test('the footer action reads Cancel when the user opened it, Skip when it opened itself', async () => {
    await renderDialog();
    expect(screen.getByTestId('mcp-consent-skip').textContent).toBe('Skip for now');

    cleanup();

    await renderDialog(reconfigureHarness());
    expect(screen.getByTestId('mcp-consent-skip').textContent).toBe('Cancel');
  });

  test.each([
    ['the close X', async () => userEvent.click(screen.getByRole('button', { name: 'Close' }))],
    ['an outside click', clickOutside],
    ['the footer Cancel', async () => userEvent.click(screen.getByTestId('mcp-consent-skip'))],
    ['Escape', async () => userEvent.keyboard('{Escape}')],
  ])('%s leaves a finished setup untouched', async (_label, dismiss) => {
    const harness = await renderDialog(reconfigureHarness());

    await dismiss();

    await waitFor(() => {
      expect(harness.dismissCalls).toEqual(['dismiss']);
    });
    expect(harness.skipCalls).toEqual([]);
    expect(harness.confirmCalls).toEqual([]);
    expect(harness.toastMessages).toEqual([]);
  });

  test.each([
    ['first-run', 'alertdialog', () => makeHarness(), 'skipCalls'],
    ['user-opened', 'dialog', reconfigureHarness, 'dismissCalls'],
  ] as const)(
    'Escape on an open disclosure in a %s dialog closes only the disclosure',
    async (_label, role, harnessFor, escapeRecord) => {
      const harness = await renderDialog(harnessFor());

      await userEvent.click(screen.getByTestId('mcp-consent-connect-info'));
      await screen.findByTestId('mcp-consent-connect-details');

      await userEvent.keyboard('{Escape}');

      await waitFor(() => expect(screen.queryByTestId('mcp-consent-connect-details')).toBeNull());
      expect(screen.getByRole(role)).toBeTruthy();
      expect(harness.skipCalls).toEqual([]);
      expect(harness.dismissCalls).toEqual([]);
      expect(harness.confirmCalls).toEqual([]);
      expect(harness.toastMessages).toEqual([]);
      expect(harness.toastErrors).toEqual([]);

      await userEvent.keyboard('{Escape}');

      await waitFor(() => expect(harness[escapeRecord]).toHaveLength(1));
    },
  );

  test('first-run still writes the skip marker — dismiss is the reopen path only', async () => {
    const harness = await renderDialog();

    await userEvent.click(screen.getByTestId('mcp-consent-skip'));

    await waitFor(() => {
      expect(harness.skipCalls).toEqual(['skip']);
    });
    expect(harness.dismissCalls).toEqual([]);
  });

  test('the footer Cancel dismisses once per click, not twice', async () => {
    const harness = await renderDialog(reconfigureHarness());

    await userEvent.click(screen.getByTestId('mcp-consent-skip'));

    await waitFor(() => {
      expect(harness.dismissCalls).toEqual(['dismiss']);
    });
  });

  test('no dismiss surface can fire while a request is in flight', async () => {
    const pending = Promise.withResolvers<OkMcpWiringResult>();
    const harness = await renderDialog(
      makeHarness({
        snapshot: { ...payload, origin: 'reconfigure' },
        confirmResult: async () => pending.promise,
      }),
    );

    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    await waitFor(() => {
      expect(screen.getByTestId('mcp-consent-add').getAttribute('aria-disabled')).toBe('true');
    });

    await userEvent.keyboard('{Escape}');
    await clickOutside();
    await userEvent.click(screen.getByTestId('mcp-consent-skip'), { force: true });

    pending.resolve({ ok: true });
    await waitFor(() => {
      expect(harness.confirmCalls.length).toBe(1);
    });
    expect(harness.dismissCalls).toEqual([]);
    expect(harness.skipCalls).toEqual([]);
  });

  test('the close X is disabled while a request is in flight', async () => {
    const pending = Promise.withResolvers<OkMcpWiringResult>();
    await renderDialog(
      makeHarness({
        snapshot: { ...payload, origin: 'reconfigure' },
        confirmResult: async () => pending.promise,
      }),
    );

    const close = screen.getByRole('button', { name: 'Close' });
    expect(close).toBeEnabled();

    await userEvent.click(screen.getByTestId('mcp-consent-add'));

    await waitFor(() => {
      expect(close).toBeDisabled();
    });
    pending.resolve({ ok: true });
  });

  test('a user-opened one is titled as customization, not as a welcome', async () => {
    await renderDialog(reconfigureHarness());

    expect(
      screen.getByRole('dialog', { name: /Customize your OpenKnowledge experience/ }),
    ).toBeTruthy();
    expect(screen.queryByText(/Welcome to OpenKnowledge/)).toBeNull();
    expect(screen.queryByText(/Let's get set up/)).toBeNull();
    expect(screen.getByRole('dialog').getAttribute('aria-describedby')).toBeNull();
  });

  test('first-run keeps the welcome title', async () => {
    await renderDialog();

    expect(screen.getByRole('alertdialog', { name: /Let's get set up/ })).toBeTruthy();
    expect(screen.getByText(/Welcome to OpenKnowledge/)).toBeTruthy();
    const descriptionId = screen.getByRole('alertdialog').getAttribute('aria-describedby');
    expect(document.getElementById(descriptionId ?? '')?.textContent).toBe(
      'Customize your OpenKnowledge experience.',
    );
  });

  test('a user-opened one still offers Finish setup', async () => {
    const harness = await renderDialog(reconfigureHarness());

    await userEvent.click(screen.getByTestId('mcp-consent-add'));

    await waitFor(() => {
      expect(harness.confirmCalls.length).toBe(1);
    });
    expect(harness.skipCalls).toEqual([]);
  });
});

describe('McpConsentDialog payload replacement', () => {
  afterEach(() => cleanup());

  function makeStoreBridge() {
    let handler: ((next: OkMcpWiringShowPayload) => void) | null = null;
    const confirm = vi.fn(() => Promise.resolve({ ok: true as const }));
    const bridge = {
      mcpWiring: {
        onShow: (cb: (next: OkMcpWiringShowPayload) => void) => {
          handler = cb;
          return () => {
            handler = null;
          };
        },
        signalReady: () => {},
        confirm,
        skip: () => Promise.resolve({ ok: true as const }),
      },
    };
    return {
      bridge,
      confirm,
      fireShow: (next: OkMcpWiringShowPayload) => handler?.(next),
    };
  }

  async function renderAgainstStore(harnessBridge: ReturnType<typeof makeStoreBridge>) {
    const store = createMcpConsentStore();
    store.install({ bridge: harnessBridge.bridge as never });
    const toastMessages: string[] = [];
    renderWithI18n(
      <TooltipProvider>
        <McpConsentDialogBody
          store={store}
          toast={{
            error: (m) => toastMessages.push(m),
            warning: (m) => toastMessages.push(m),
            message: (m) => toastMessages.push(m),
          }}
        />
      </TooltipProvider>,
    );
    return { store, toastMessages };
  }

  test('a reconfigure arriving over an open first-run swaps the shell', async () => {
    const b = makeStoreBridge();
    await renderAgainstStore(b);

    act(() => b.fireShow({ ...payload, origin: 'first-run' }));
    await waitFor(() => {
      expect(screen.getByRole('alertdialog')).toBeTruthy();
    });

    act(() => b.fireShow({ ...payload, origin: 'reconfigure' }));

    await waitFor(() => {
      expect(screen.getByRole('dialog')).toBeTruthy();
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByTestId('mcp-consent-skip').textContent).toBe('Cancel');
  });

  test('a replacement remounts the form rather than inheriting its state', async () => {
    const b = makeStoreBridge();
    let releaseConfirm!: () => void;
    b.confirm.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseConfirm = () => resolve({ ok: true });
        }),
    );
    await renderAgainstStore(b);

    act(() => b.fireShow({ ...payload, origin: 'first-run' }));
    await waitFor(() => {
      expect(screen.getByTestId('mcp-consent-add')).toBeTruthy();
    });
    await userEvent.click(screen.getByTestId('mcp-consent-add'));
    await waitFor(() => {
      expect(screen.getByTestId('mcp-consent-add').getAttribute('aria-disabled')).toBe('true');
    });

    act(() => b.fireShow({ ...payload, origin: 'reconfigure' }));

    await waitFor(() => {
      expect(screen.getByTestId('mcp-consent-add').getAttribute('aria-disabled')).toBe('false');
    });
    expect((screen.getByTestId('mcp-consent-skip') as HTMLButtonElement).disabled).toBe(false);

    releaseConfirm();
  });
});
