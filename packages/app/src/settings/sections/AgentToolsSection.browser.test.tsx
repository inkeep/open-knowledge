import {
  type ApplyIntent,
  buildConnectionsView,
  executePlan,
  planIntents,
} from '@inkeep/openknowledge-core/agent-registry';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { CONNECTIONS_READ_DEADLINE_MS } from '@/components/settings/agent-connections-read-state';
import { Button } from '@/components/ui/base-button';
import { type BrainEntry, enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AgentToolsSection, type AgentToolsSectionProps } from './AgentToolsSection';
import { connectionAnswer, connectionSnapshot } from './agent-connections.test-helper';

const noInstalledTools = { apps: {}, clis: {} };

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

function cloudBrain(brainId: string, name: string): BrainEntry {
  const server = parseCloudServer('https://cloud.example');
  const id = parseCloudBrainId(brainId);
  if (server === undefined || id === undefined) throw new Error('a fixture value was refused');
  return {
    brain: {
      host: 'cloud',
      account: { server, accountId: 'account-a' },
      workspaceId: 'w',
      brainId: id,
    },
    name,
  };
}

const BRAIN_A = cloudBrain('b1058f9d-ef68-4ce4-88f1-02eab6d09ae4', 'Brain A');
const BRAIN_B = cloudBrain('4f2c0e1a-7d3b-4c59-9a6e-2b8d1f0c3e57', 'Brain B');

test('tool statuses sit beside their actions and remain readable at phone width', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(900, 730);
  const snapshot = connectionSnapshot(
    ['claude', 'codex', 'copilot', 'cursor', 'opencode', 'lm-studio'],
    {
      'claude/mcp/user/config-entry': { state: 'satisfied' },
      'claude/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'claude/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
      'opencode/mcp/user/config-entry': { state: 'drifted' },
    },
  );
  mountSettingsSection(() => (
    <div className="p-4">
      <AgentToolsSection
        applyConnections={async () => connectionAnswer(snapshot)}
        installed={noInstalledTools}
      />
    </div>
  ));
  const section = await screen.findByRole('region', { name: 'MCP and Skill' });
  expect(within(section).getByRole('heading', { name: 'MCP and Skill' })).toBeVisible();
  expect(
    within(section).getByText('Add the OpenKnowledge MCP and skill to any agent on your computer.'),
  ).toBeVisible();
  expect(
    within(section).queryByText(
      'Connected tools can read the brains you can view and can edit only the brains you can edit.',
    ),
  ).toBeNull();

  const turnOnStep = 'Turn it on in Cursor › Customize › MCPs';
  const cases = [
    ['Claude Code', 'Manage', 'Connected', 'Connected'],
    ['Codex', 'Manage', 'Connected', 'Connected'],
    ['Cursor', 'Manage', 'Not connected', `Not connected ${turnOnStep}`],
    ['GitHub Copilot', 'Connect', 'Not connected', 'Not connected'],
    ['OpenCode', 'Update', 'Outdated', 'Outdated'],
  ] as const;
  const rows = [];
  for (const [name, action, label, description] of cases) {
    const row = await within(section).findByRole('group', { name });
    const button = within(row).getByRole('button', { name: `${action} ${name}` });
    const status = within(row).getByText(label);
    expect(status).toBeVisible();
    expect(button).toHaveAccessibleDescription(description);
    expect(row).toHaveAccessibleDescription(description);
    expect(status.closest('[aria-live="polite"]')).toHaveTextContent(description);
    const statusBox = status.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    expect(statusBox.right, name).toBeLessThan(buttonBox.left);
    expect(statusBox.top, name).toBeLessThan(buttonBox.bottom);
    expect(statusBox.bottom, name).toBeGreaterThan(buttonBox.top);
    expect(within(row).queryByText('MCP')).toBeNull();
    expect(within(row).queryByText('CLI + Skill')).toBeNull();
    rows.push({ row, button, status, name });
  }
  const cursor = within(section).getByRole('group', { name: 'Cursor' });
  expect(within(cursor).getByText(turnOnStep, { ignore: '.sr-only' })).toBeVisible();
  expect(within(cursor).queryByRole('button', { name: /Dismiss/ })).toBeNull();
  expect(
    within(section).queryByText('Managing agent connections is unavailable in this build.'),
  ).toBeNull();
  expect(within(section).getAllByRole('group')).toHaveLength(5);

  await page.viewport(320, 730);
  await vi.waitFor(() => expect(window.innerWidth).toBe(320));
  for (const { row, button, status, name } of rows) {
    const statusBox = status.getBoundingClientRect();
    const buttonBox = button.getBoundingClientRect();
    const rowBox = row.getBoundingClientRect();
    expect(status).toBeVisible();
    expect(button).toBeVisible();
    expect(rowBox.right, name).toBeLessThanOrEqual(window.innerWidth);
    for (const box of [statusBox, buttonBox]) {
      expect(box.left, name).toBeGreaterThanOrEqual(rowBox.left);
      expect(box.right, name).toBeLessThanOrEqual(rowBox.right);
    }
    expect(
      statusBox.right <= buttonBox.left ||
        statusBox.bottom <= buttonBox.top ||
        buttonBox.bottom <= statusBox.top,
      name,
    ).toBe(true);
  }
});

test.each([
  { mcp: true, cliSkill: true },
  { mcp: true, cliSkill: false },
  { mcp: false, cliSkill: true },
])(
  'Manage shows the connected routes (MCP: $mcp, CLI and Skill: $cliSkill)',
  async ({ mcp, cliSkill }) => {
    const snapshot = connectionSnapshot(['codex'], {
      ...(mcp ? { 'codex/mcp/user/config-entry': { state: 'satisfied' } } : {}),
      ...(cliSkill
        ? {
            'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
            'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
          }
        : {}),
    });
    const h = mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => connectionAnswer(snapshot)}
      />
    ));
    const manage = await screen.findByRole('button', { name: 'Manage Codex' });
    await h.user.click(manage);
    const dialog = await screen.findByRole('dialog', { name: 'Codex' });
    const intro =
      'Choose what OpenKnowledge sets up for Codex in the terminal, IDE and ChatGPT app.';
    const routeNote =
      'Also connected through the openknowledge command and the Skill. Turning off Skill disconnects this route.';
    expect(dialog).toHaveAccessibleDescription(cliSkill ? `${intro} ${routeNote}` : intro);
    for (const [label, connected] of [
      ['MCP', mcp],
      ['CLI + Skill', cliSkill],
    ] as const) {
      if (connected) expect(within(dialog).getByText(label)).toBeVisible();
      else expect(within(dialog).queryByText(label)).toBeNull();
    }
    const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
    const globalMcp = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
    expect(skill).toHaveAttribute('aria-checked', String(cliSkill));
    expect(globalMcp).toHaveAttribute('aria-checked', String(mcp));
    expect(within(dialog).getByRole('button', { name: 'Save changes' })).toBeDisabled();
  },
);

test.each([
  ['global MCP', { 'cursor/mcp/user/config-entry': { state: 'satisfied' } }],
  [
    'both MCP entries',
    {
      'cursor/mcp/user/config-entry': { state: 'satisfied' },
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
    },
  ],
  [
    'command and Skill',
    {
      'cursor/mcp/project/config-entry': { state: 'satisfied' },
      'cursor/skill/user/skill-bundle-copy': { state: 'satisfied' },
      'cursor/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
    },
  ],
] as const)('Cursor connected through %s needs no enable hint', async (_route, probes) => {
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(connectionSnapshot(['cursor'], probes))}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Cursor' });
  expect(within(row).getByText('Connected')).toBeVisible();
  expect(within(row).getByRole('button', { name: 'Manage Cursor' })).toHaveAccessibleDescription(
    'Connected',
  );
  expect(within(row).queryByText('Turn it on in Cursor › Customize › MCPs')).toBeNull();
});

test('Manage shows no route badge while Cursor still needs turning on', async () => {
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () =>
        connectionAnswer(
          connectionSnapshot(['cursor'], {
            'cursor/mcp/project/config-entry': { state: 'satisfied' },
          }),
        )
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Cursor' });
  expect(within(row).getByText('Not connected')).toBeVisible();
  await h.user.click(within(row).getByRole('button', { name: 'Manage Cursor' }));
  const dialog = await screen.findByRole('dialog', { name: 'Cursor' });
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeVisible();
  expect(within(dialog).queryByText('MCP')).toBeNull();
  expect(within(dialog).queryByText('CLI + Skill')).toBeNull();
});

type ReadConnections = NonNullable<AgentToolsSectionProps['applyConnections']>;

function ReplaceableReader({
  first,
  second,
}: {
  readonly first: ReadConnections;
  readonly second: ReadConnections;
}) {
  const [replaced, setReplaced] = useState(false);
  return (
    <>
      <Button onClick={() => setReplaced(true)}>Replace reader</Button>
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={replaced ? second : first}
      />
    </>
  );
}

test('an abandoned reader cannot replace the check in progress', async () => {
  const abandoned = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  const current = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  let signal: AbortSignal | undefined;
  const first: ReadConnections = (_intents, options) => {
    signal = options?.webSignal;
    return abandoned.promise;
  };
  const h = mountSettingsSection(() => (
    <ReplaceableReader first={first} second={() => current.promise} />
  ));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(signal?.aborted).toBe(false);
  await h.user.click(screen.getByRole('button', { name: 'Replace reader' }));
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  await act(async () => abandoned.resolve(connectionAnswer(null)));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  current.resolve(connectionAnswer(connectionSnapshot()));
  expect(await screen.findByRole('group', { name: 'Codex' })).toBeVisible();
});

test('a failed read offers Try again, keeps focus during the attempt, and returns focus to the section', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  let reads = 0;
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={() => {
        reads++;
        return reads === 1 ? Promise.resolve(connectionAnswer(null)) : pending.promise;
      }}
    />
  ));
  const section = await screen.findByRole('region', { name: 'MCP and Skill' });
  expect(
    await within(section).findByText("Couldn't check which tools are connected."),
  ).toBeVisible();
  expect(within(section).queryByText('No AI tools found on this device.')).toBeNull();
  const retry = within(section).getByRole('button', { name: 'Try again' });
  await h.user.click(retry);
  expect(document.activeElement).toBe(retry);
  expect(retry).toBeDisabled();
  await h.user.keyboard('{Enter}{Enter}');
  expect(document.activeElement).toBe(retry);
  expect(reads).toBe(2);
  expect(within(section).getByText('Checking your AI tools…')).toBeVisible();
  pending.resolve(connectionAnswer(connectionSnapshot()));
  await within(section).findByRole('group', { name: 'Codex' });
  await vi.waitFor(() =>
    expect(document.activeElement).toBe(
      within(section).getByRole('heading', { name: 'MCP and Skill' }),
    ),
  );
});

test('a timed-out read stops checking and still accepts its late answer', async () => {
  const pending = Promise.withResolvers<ReturnType<typeof connectionAnswer>>();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => vi.useRealTimers());
  mountSettingsSection(() => (
    <AgentToolsSection installed={noInstalledTools} applyConnections={() => pending.promise} />
  ));
  await act(() => vi.advanceTimersByTimeAsync(CONNECTIONS_READ_DEADLINE_MS - 1));
  expect(screen.getByText('Checking your AI tools…')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(1));
  expect(screen.getByText("Couldn't check which tools are connected.")).toBeVisible();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  vi.useRealTimers();
  pending.resolve(
    connectionAnswer(
      connectionSnapshot(['codex'], {
        'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
        'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      }),
    ),
  );
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Connected')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
});

test.each([false, true])(
  'a build that cannot write still shows status and explains why (development: %s)',
  async (devBuild) => {
    mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => ({
          ok: false,
          error: 'Managing AI tool connections is unavailable in this build.',
          unavailable: true,
          ...(devBuild ? { devBuild: true } : {}),
          report: { actions: [], conflicts: [], withheld: [] },
          snapshot: connectionSnapshot(),
        })}
      />
    ));
    const section = await screen.findByRole('region', { name: 'MCP and Skill' });
    const row = await within(section).findByRole('group', { name: 'Codex' });
    expect(within(row).getByText('Not connected')).toBeVisible();
    expect(within(row).queryByRole('button')).toBeNull();
    const restriction = devBuild
      ? "This development build can't connect agents, so it won't change the agent setup of your installed OpenKnowledge app."
      : 'Managing agent connections is unavailable in this build.';
    expect(within(section).getAllByText(restriction)).toHaveLength(1);
    expect(within(section).getByText(restriction)).toBeVisible();
    expect(within(section).queryByText("Couldn't check which tools are connected.")).toBeNull();
  },
);

test('Update opens the shared dialog, saves exactly the ticked change, and returns focus to the updated tool', async () => {
  const before = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'drifted' },
    'codex/mcp/project/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const after = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/mcp/project/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const writes: unknown[] = [];
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) => {
        if (intents.length === 0) return connectionAnswer(before);
        writes.push(intents);
        return connectionAnswer(after);
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  const update = within(row).getByRole('button', { name: 'Update Codex' });
  expect(update).toHaveAccessibleDescription('Outdated');
  const liveStatus = within(row).getByText('Outdated').closest('[aria-live]');
  expect(liveStatus).toHaveAttribute('aria-live', 'polite');
  await h.user.click(update);
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Replace and save' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(writes).toEqual([[{ satisfierId: 'codex/mcp/user/config-entry', desired: 'present' }]]);
  const connected = within(row).getByText('Connected');
  expect(connected).toBeVisible();
  expect(connected.closest('[aria-live]')).toBe(liveStatus);
  expect(row).toHaveAccessibleDescription('Connected');
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

test('Connect opens setup, a failed write keeps the tool status, and Cancel restores focus', async () => {
  const before = connectionSnapshot();
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) =>
        intents.length === 0
          ? connectionAnswer(before)
          : { ...connectionAnswer(null), ok: false, error: 'IPC channel closed' }
      }
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Connect Codex' }));
  const dialog = await screen.findByRole('dialog', {
    name: 'Codex',
  });
  expect(
    within(dialog).queryByText(
      'Connected tools can read the brains you can view and can edit only the brains you can edit.',
    ),
  ).toBeNull();
  expect(within(dialog).queryByText(/Also connected through/)).toBeNull();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('IPC channel closed');
  await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(within(row).getByText('Not connected')).toBeVisible();
  expect(screen.queryByText("Couldn't check which tools are connected.")).toBeNull();
  await vi.waitFor(() => expect(document.activeElement).toBe(row));
});

test('a brain switch reads the tools again and an open dialog drops its draft', async () => {
  let reads = 0;
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => {
        reads++;
        return connectionAnswer(connectionSnapshot());
      }}
    />
  ));
  act(() => enterBrain(BRAIN_A));
  onTestFinished(() => switchBrainScope(getBrainScope()));
  await vi.waitFor(() => expect(reads).toBe(2));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Connect Codex' }));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).not.toBeChecked();
  act(() => enterBrain(BRAIN_B));
  await vi.waitFor(() => expect(reads).toBe(3));
  await vi.waitFor(() =>
    expect(
      within(screen.getByRole('dialog')).getByRole('checkbox', { name: 'Skill' }),
    ).toBeChecked(),
  );
});

test('installed facts come from the app and terminal maps, and a configured tool that is not installed stays off the list', async () => {
  const snapshot = {
    ...connectionSnapshot([], {
      'cursor/mcp/user/config-entry': { state: 'satisfied' },
      'codex/mcp/user/config-entry': { state: 'foreign' },
      'claude/mcp/user/config-entry': { state: 'satisfied' },
    }),
  };
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={{ apps: { cursor: { installed: true } }, clis: { codex: true } }}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const section = await screen.findByRole('region', { name: 'MCP and Skill' });
  const cursor = await within(section).findByRole('group', { name: 'Cursor' });
  const codex = within(section).getByRole('group', { name: 'Codex' });
  expect(within(section).queryByRole('group', { name: 'Claude Code' })).toBeNull();
  expect(within(section).getAllByRole('group')).toHaveLength(2);
  expect(within(cursor).getByText('Connected')).toBeVisible();
  expect(within(cursor).queryByText('CLI + Skill')).toBeNull();
  expect(within(cursor).queryByText('Not connected')).toBeNull();
  expect(within(codex).getByText('Not connected')).toBeVisible();
  expect(within(codex).queryByText('Connected')).toBeNull();
  expect(within(codex).getByRole('button', { name: 'Connect Codex' })).toBeVisible();
  expect(within(codex).queryByRole('button', { name: 'Update Codex' })).toBeNull();
});

test.each(['empty', 'unreachable'] as const)(
  'an %s read reports failure instead of no installed tools',
  async (kind) => {
    mountSettingsSection(() => (
      <AgentToolsSection
        installed={noInstalledTools}
        applyConnections={async () => {
          if (kind === 'unreachable') throw new Error('bridge unavailable');
          return connectionAnswer({
            probes: { env: 'desktop', satisfiers: {} },
            detection: { detected: [], probed: false },
          });
        }}
      />
    ));
    const section = await screen.findByRole('region', { name: 'MCP and Skill' });
    expect(
      await within(section).findByText("Couldn't check which tools are connected."),
    ).toBeVisible();
    expect(within(section).queryByText('No AI tools found on this device.')).toBeNull();
    expect(within(section).queryByRole('group')).toBeNull();
  },
);

test('a completed read with no installed tools shows the empty state', async () => {
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(connectionSnapshot([]))}
    />
  ));
  expect(await screen.findByText('No AI tools found on this device.')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

test('a foreign entry stays Not connected with Connect and an isolated Skill needs the command', async () => {
  const snapshot = connectionSnapshot(['codex', 'claude'], {
    'codex/mcp/user/config-entry': { state: 'foreign' },
    'claude/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Not connected')).toBeVisible();
  expect(within(codex).getByRole('button', { name: 'Connect Codex' })).toBeVisible();
  const claude = screen.getByRole('group', { name: 'Claude Code' });
  expect(within(claude).getByText('Not connected')).toBeVisible();
  expect(within(claude).getByRole('button', { name: 'Connect Claude Code' })).toBeVisible();
});

test('a partial removal keeps what is left, and the retry sends only that', async () => {
  const before = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const partly = connectionSnapshot(['codex'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
  });
  const view = buildConnectionsView(before);
  const writes: ApplyIntent[][] = [];
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async (intents) => {
        if (intents.length === 0) return connectionAnswer(writes.length === 0 ? before : partly);
        writes.push([...intents]);
        if (writes.length > 1) return connectionAnswer(connectionSnapshot());
        return {
          ok: false,
          error: 'Some AI tool connections could not be changed.',
          snapshot: partly,
          report: await executePlan(planIntents(intents, view), (step) =>
            step.piece === 'mcp'
              ? { action: 'removed' }
              : { action: 'failed', errorId: 'write-failed' },
          ),
        };
      }}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove from Codex' }));
  await within(dialog).findByRole('alert');
  expect(writes).toHaveLength(1);
  expect(writes[0]).toHaveLength(2);
  expect(writes[0]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'absent' },
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
    ]),
  );
  const retry = within(dialog).getByRole('button', { name: 'Remove from Codex' });
  expect(retry).toBeEnabled();
  await h.user.click(retry);
  await vi.waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1]).toEqual([
    { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
  ]);
});

test('Manage filters the shared Skill to installed tools and locks it', async () => {
  const shared = {
    state: 'satisfied',
    path: '~/.agents/skills/openknowledge/',
  } as const;
  const snapshot = connectionSnapshot(['codex', 'copilot'], {
    'codex/skill/user/skill-bundle-copy': { ...shared, sharedWith: ['copilot', 'openclaw'] },
    'copilot/skill/user/skill-bundle-copy': { ...shared, sharedWith: ['codex', 'openclaw'] },
    'openclaw/skill/user/central-store-copy': { ...shared, sharedWith: ['codex', 'copilot'] },
    'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
  });
  const h = mountSettingsSection(() => (
    <AgentToolsSection
      installed={noInstalledTools}
      applyConnections={async () => connectionAnswer(snapshot)}
    />
  ));
  const row = await screen.findByRole('group', { name: 'Codex' });
  await h.user.click(within(row).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeDisabled();
  expect(skill).toHaveAccessibleDescription(/shared with GitHub Copilot,/);
  expect(skill).not.toHaveAccessibleDescription(/OpenClaw/);
  expect(
    within(dialog).getByText(
      /This route stays connected while other tools on this device share the Skill/,
    ),
  ).toBeVisible();
});
