import {
  type ApplyIntent,
  buildConnectionsView,
  executePlan,
  type HostSnapshot,
  planIntents,
} from '@inkeep/openknowledge-core/agent-registry';
import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { intentsForParts } from '@/components/settings/AgentConnectionDialogs';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import {
  connectionAnswer,
  connectionFor,
  connectionSnapshot,
} from './agent-connections.test-helper';
import type { ConnectToolDialogProps } from './ConnectToolDialog';
import { ConnectToolDialog } from './ConnectToolDialog';

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

function plannedWriter(snapshot: HostSnapshot, requests: ApplyIntent[][]) {
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const onSave: ConnectToolDialogProps['onSave'] = async (parts, alsoRemove) => {
    const intents = intentsForParts(connection, parts, alsoRemove);
    requests.push(intents);
    const plan = planIntents(intents, view);
    return plan.conflicts.length === 0
      ? connectionAnswer(snapshot)
      : {
          ...connectionAnswer(snapshot),
          ok: false,
          report: { actions: [], conflicts: [...plan.conflicts], withheld: [...plan.withheld] },
        };
  };
  return { connection, onSave };
}

const BACK = '{Shift>}{Tab}{/Shift}';

async function tipReachedFrom(
  h: ReturnType<typeof mountSettingsSection>,
  checkbox: HTMLElement,
  keys: string,
) {
  checkbox.focus();
  await h.user.keyboard(keys);
  const tip = document.activeElement;
  if (!(tip instanceof HTMLElement)) throw new Error('the keyboard reached no element');
  return tip;
}

test('Cloud setup selects Global MCP server and Skill and explains what Codex covers', async () => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' }, platform: 'darwin' });
  const snapshot = connectionSnapshot();
  mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog', { name: /Codex/ });
  expect(within(dialog).getByRole('checkbox', { name: 'Global MCP server' })).toBeChecked();
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeChecked();
  expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2);
  expect(dialog).toHaveAccessibleName('Codex');
  expect(dialog).toHaveAccessibleDescription(
    'Choose what OpenKnowledge sets up for Codex in the terminal, IDE and ChatGPT app.',
  );
  const device = within(dialog).getByRole('group', { name: 'This Mac' });
  expect(device).toHaveAccessibleName('This Mac');
  expect(device).not.toHaveAccessibleDescription();
  expect(within(device).getAllByRole('checkbox')).toHaveLength(2);
  expect(within(dialog).queryByText(/Also connected through/)).toBeNull();
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
  expect(within(dialog).queryByRole('button', { name: 'Close' })).toBeNull();
});

test('unticking either default only saves the part still ticked', async () => {
  const snapshot = connectionSnapshot();
  const connection = connectionFor(snapshot);
  const intents: ApplyIntent[][] = [];
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={async (parts, alsoRemove) => {
        intents.push(intentsForParts(connection, parts, alsoRemove));
        return connectionAnswer(snapshot);
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const mcp = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  await h.user.click(mcp);
  expect(skill).toBeChecked();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await h.user.click(mcp);
  await h.user.click(skill);
  expect(mcp).toBeChecked();
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect(intents).toEqual([
    [{ satisfierId: connection.cells.discoverySkill?.satisfierId, desired: 'present' }],
    [{ satisfierId: connection.cells.globalMcp?.satisfierId, desired: 'present' }],
  ]);
});

test('Save sends only the selected changes and preserves a hidden brain connection', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/project/config-entry': { state: 'satisfied' },
  });
  const saved: Parameters<ConnectToolDialogProps['onSave']>[] = [];
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async (...args) => {
        saved.push(args);
        return connectionAnswer(snapshot);
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('checkbox', { name: 'Global MCP server' })).not.toBeChecked();
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).not.toBeChecked();
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect(saved).toEqual([
    [
      {
        projectMcp: true,
        projectSkill: false,
        globalMcp: false,
        discoverySkill: true,
      },
      undefined,
    ],
  ]);
});

test('a failed save stays visible until a later refusal replaces it, and editing clears the refusal', async () => {
  const snapshot = connectionSnapshot();
  let attempts = 0;
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      validateSave={() => (attempts > 0 ? 'Choose a different setup.' : null)}
      onSave={async () => {
        attempts++;
        return { ...connectionAnswer(snapshot), ok: false, error: 'disk full' };
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('disk full');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect(within(dialog).getByRole('alert').textContent).toBe('Choose a different setup.');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  expect(within(dialog).queryByRole('alert')).toBeNull();
  expect(attempts).toBe(1);
});

test('removing a shared Skill asks before removing the peer copy too', async () => {
  const snapshot = connectionSnapshot(['codex', 'openclaw'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied', sharedWith: ['openclaw'] },
    'openclaw/skill/user/central-store-copy': { state: 'satisfied', sharedWith: ['codex'] },
  });
  const requests: ApplyIntent[][] = [];
  const { connection, onSave } = plannedWriter(snapshot, requests);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog connection={connection} open onOpenChange={() => {}} onSave={onSave} />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove from Codex' }));
  expect(
    await within(dialog).findByText(/Removing it here removes it for OpenClaw too/),
  ).toBeVisible();
  expect(requests).toEqual([
    [{ satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' }],
  ]);
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove for both' }));
  expect(requests).toHaveLength(2);
  expect(requests[1]).toHaveLength(2);
  expect(requests[1]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'openclaw/skill/user/central-store-copy', desired: 'absent' },
    ]),
  );
});

test('a Skill shared with an installed tool explains its lock and the terminal route', async () => {
  const snapshot = connectionSnapshot(['codex', 'copilot'], {
    'codex/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['copilot', 'openclaw'],
      path: '~/.agents/skills/openknowledge/',
    },
    'copilot/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'openclaw'],
      path: '~/.agents/skills/openknowledge/',
    },
    'openclaw/skill/user/central-store-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'copilot'],
      path: '~/.agents/skills/openknowledge/',
    },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
      isInstalled={(id) => id === 'copilot' || id === 'codex'}
      routes={{ mcp: false, cliSkill: true }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeDisabled();
  expect(skill).toHaveAccessibleDescription(/shared with GitHub Copilot,/);
  expect(skill).not.toHaveAccessibleDescription(/OpenClaw/);
  expect(
    within(dialog).getByText(
      "This setup is shared with GitHub Copilot, so it can't be turned off for Codex alone.",
    ),
  ).toBeVisible();
  expect(
    within(dialog).getByText(
      /This route stays connected while other tools on this device share the Skill/,
    ),
  ).toBeVisible();
  const tip = await tipReachedFrom(
    h,
    within(dialog).getByRole('checkbox', { name: 'Global MCP server' }),
    '{Tab}{Tab}',
  );
  expect(tip).toHaveAccessibleName('More information about Skill');
  expect(await screen.findByText('~/.agents/skills/openknowledge/')).toBeVisible();
});

function RememberingDialog({
  onOpen,
  onSaved,
}: {
  readonly onOpen: () => void;
  readonly onSaved: () => void;
}) {
  const [remember, setRemember] = useState(false);
  const snapshot = connectionSnapshot();
  return (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => {
        onSaved();
        return connectionAnswer(snapshot);
      }}
      alternateAction={{
        label: 'Open without setup',
        onClick: onOpen,
        preference: {
          checked: remember,
          label: 'Remember this choice',
          onCheckedChange: setRemember,
        },
      }}
    />
  );
}

test('the alternate Open action keeps its remembered choice separate from Save', async () => {
  let opened = false;
  let saved = false;
  const h = mountSettingsSection(() => (
    <RememberingDialog
      onOpen={() => {
        opened = true;
      }}
      onSaved={() => {
        saved = true;
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const remember = within(dialog).getByRole('checkbox', { name: 'Remember this choice' });
  expect(remember).not.toBeChecked();
  await h.user.click(remember);
  expect(remember).toBeChecked();
  await h.user.click(within(dialog).getByRole('button', { name: 'Open without setup' }));
  expect(opened).toBe(true);
  expect(saved).toBe(false);
});

test.each(['claude', 'pi', 'antigravity'] as const)(
  '%s offers the same two machine parts',
  async (id) => {
    const snapshot = connectionSnapshot([id]);
    mountSettingsSection(() => (
      <ConnectToolDialog
        connection={connectionFor(snapshot, id)}
        open
        onOpenChange={() => {}}
        onSave={async () => connectionAnswer(snapshot)}
      />
    ));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('checkbox', { name: 'Global MCP server' })).toBeChecked();
    expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeChecked();
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2);
  },
);

const MAIN_FAILURE = 'Some AI tool connections could not be changed.';

test.each([
  [
    'surface-missing',
    'skipped_missing',
    'This agent has no file of this kind on this device yet. Open the agent once, then check again.',
  ],
  [
    'write-declined',
    'declined',
    'OpenKnowledge left this file alone because it could not parse it safely. Fix the file by hand, then try again.',
  ],
  [
    'write-failed',
    'failed',
    'Writing this file failed. Check the OpenKnowledge log for the reason.',
  ],
  [
    'executor-threw',
    'failed',
    'Writing this file failed. Check the OpenKnowledge log for the reason.',
  ],
] as const)(
  'a %s report names the failed part and its reason',
  async (errorId, action, message) => {
    const snapshot = connectionSnapshot();
    const connection = connectionFor(snapshot);
    const view = buildConnectionsView(snapshot);
    const h = mountSettingsSection(() => (
      <ConnectToolDialog
        connection={connection}
        open
        onOpenChange={() => {}}
        onSave={async (parts, alsoRemove) => ({
          ...connectionAnswer(snapshot),
          ok: false,
          error: MAIN_FAILURE,
          report: await executePlan(
            planIntents(intentsForParts(connection, parts, alsoRemove), view),
            (step) => (step.piece === 'mcp' ? { action, errorId } : { action: 'written' }),
          ),
        })}
      />
    ));
    const dialog = await screen.findByRole('dialog');
    await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
    await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
    const alert = await within(dialog).findByRole('alert');
    expect(partReason(alert, 'Global MCP server')).toContain(message);
    expect(within(alert).getByText(MAIN_FAILURE)).toBeVisible();
  },
);

test('a foreign entry found while removing a Global MCP server explains itself and offers no widening', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
  });
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const sent: ApplyIntent[][] = [];
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={async (parts, alsoRemove) => {
        const intents = intentsForParts(connection, parts, alsoRemove);
        sent.push(intents);
        return {
          ...connectionAnswer(snapshot),
          ok: false,
          error: MAIN_FAILURE,
          report: await executePlan(planIntents(intents, view), () => ({
            action: 'skipped_foreign',
            errorId: 'foreign-artifact',
          })),
        };
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Remove from Codex' }));
  const alert = await within(dialog).findByRole('alert');
  expect(sent).toEqual([[{ satisfierId: 'codex/mcp/user/config-entry', desired: 'absent' }]]);
  expect(partReason(alert, 'Global MCP server')).toContain(
    "OpenKnowledge does not recognize this entry, and cannot safely replace it in this file's format.",
  );
  expect(within(dialog).queryByRole('button', { name: /Remove for (both|all)/ })).toBeNull();
});

function partReason(alert: HTMLElement, part: string): string {
  const title = within(alert).getByText(part);
  const row = title.parentElement;
  if (row === null) throw new Error(`no row holds ${part}`);
  return row.textContent ?? '';
}

test('one failed save lists each failed part with its own reason', async () => {
  const snapshot = connectionSnapshot();
  const connection = connectionFor(snapshot);
  const view = buildConnectionsView(snapshot);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connection}
      open
      onOpenChange={() => {}}
      onSave={async (parts, alsoRemove) => ({
        ...connectionAnswer(snapshot),
        ok: false,
        report: await executePlan(
          planIntents(intentsForParts(connection, parts, alsoRemove), view),
          (step) =>
            step.piece === 'mcp'
              ? { action: 'declined', errorId: 'write-declined' }
              : { action: 'failed', errorId: 'write-failed' },
        ),
      })}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  const alert = await within(dialog).findByRole('alert');
  const mcpReason = partReason(alert, 'Global MCP server');
  expect(mcpReason).toContain('left this file alone because it could not parse it safely');
  expect(mcpReason).not.toContain('Writing this file failed.');
  const skillReason = partReason(alert, 'Skill');
  expect(skillReason).toContain(
    'Writing this file failed. Check the OpenKnowledge log for the reason.',
  );
  expect(skillReason).not.toContain('could not parse it safely');
});

test('Skill shared only with an uninstalled peer can be turned off', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/skill/user/skill-bundle-copy': { state: 'satisfied', sharedWith: ['openclaw'] },
    'openclaw/skill/user/central-store-copy': { state: 'satisfied', sharedWith: ['codex'] },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      isInstalled={(id) => id === 'codex'}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  expect(skill).toBeChecked();
  expect(within(dialog).queryByText(/shared with|folder is also/)).toBeNull();
  await h.user.click(skill);
  expect(skill).not.toBeChecked();
  expect(within(dialog).getByRole('button', { name: 'Remove from Codex' })).toBeEnabled();
});

test('a config OpenKnowledge cannot safely replace stays blocked with its reason', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'foreign' },
  });
  mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const mcp = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
  expect(mcp).toBeDisabled();
  expect(mcp).toHaveAccessibleDescription(/cannot safely replace it in this file's format/);
});

test('a rejected save reports its cause and keeps the choices and Cancel', async () => {
  const snapshot = connectionSnapshot();
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => {
        throw new Error('desktop bridge closed');
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect((await within(dialog).findByRole('alert')).textContent).toContain('desktop bridge closed');
  expect(within(dialog).getByRole('checkbox', { name: 'Skill' })).toBeChecked();
  expect(within(dialog).getByRole('button', { name: 'Cancel' })).toBeEnabled();
});

test('a changed entry asks for Replace and save before writing', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'drifted' },
  });
  let saves = 0;
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => {
        saves++;
        return connectionAnswer(snapshot);
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  expect(within(dialog).getByRole('button', { name: 'Replace and save' })).toBeEnabled();
  expect(saves).toBe(0);
  await h.user.click(within(dialog).getByRole('button', { name: 'Replace and save' }));
  expect(saves).toBe(1);
});

test('a mixed draft counts the changed parts without claiming a full disconnect', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'satisfied' },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  expect(within(dialog).getByRole('status').textContent).toBe('1 added · 1 removed');
  expect(within(dialog).getByRole('button', { name: 'Save changes' })).toBeEnabled();
});

function ControlledDialog({
  save,
  onClosed,
}: {
  readonly save: ConnectToolDialogProps['onSave'];
  readonly onClosed?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [snapshot] = useState(() => connectionSnapshot());
  return (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) onClosed?.();
      }}
      onSave={save}
    />
  );
}

test('Escape closes a part tip before closing the dialog and keeps the draft', async () => {
  const h = mountSettingsSection(() => (
    <ControlledDialog save={async () => connectionAnswer(connectionSnapshot())} />
  ));
  const dialog = await screen.findByRole('dialog');
  const skill = within(dialog).getByRole('checkbox', { name: 'Skill' });
  await h.user.click(skill);
  await h.user.keyboard('{Tab}');
  expect(document.activeElement).toHaveAccessibleName('More information about Skill');
  const tip = await screen.findByText('Installs the OpenKnowledge Skill for this agent.');
  await h.user.keyboard('{Escape}');
  await vi.waitFor(() => expect(tip.isConnected).toBe(false));
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(skill).not.toBeChecked();
  await h.user.keyboard('{Escape}');
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('a saved setup that is not ready stays open in a host that holds open', async () => {
  let closed = false;
  const h = mountSettingsSection(() => (
    <ControlledDialog
      save={async () => ({ kind: 'saved-not-ready', message: 'Saved. Restart Codex.' })}
      onClosed={() => {
        closed = true;
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  expect(await within(dialog).findByText('Saved. Restart Codex.')).toBeVisible();
  await new Promise(requestAnimationFrame);
  expect(closed).toBe(false);
  expect(screen.getByRole('dialog')).toBe(dialog);
});

test('after a returned failure Save stays usable and Cancel closes', async () => {
  let saves = 0;
  const h = mountSettingsSection(() => (
    <ControlledDialog
      save={async () => {
        saves++;
        return {
          ...connectionAnswer(null),
          ok: false,
          error: 'Some AI tool connections could not be changed.',
        };
      }}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await within(dialog).findByRole('alert');
  const save = within(dialog).getByRole('button', { name: 'Save changes' });
  expect(save).toBeEnabled();
  await h.user.click(save);
  await vi.waitFor(() => expect(saves).toBe(2));
  await h.user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

function HeldSaveDialog({ save }: { readonly save: ConnectToolDialogProps['onSave'] }) {
  const [open, setOpen] = useState(true);
  const snapshot = connectionSnapshot();
  return (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open={open}
      onOpenChange={setOpen}
      onSave={save}
    />
  );
}

test('a pending save keeps its dialog open and closes only when the save answers', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ConnectToolDialogProps['onSave']>>>();
  const h = mountSettingsSection(() => <HeldSaveDialog save={() => pending.promise} />);
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  await h.user.keyboard('{Escape}');
  expect(dialog).toBeVisible();
  expect(within(dialog).getByRole('button', { name: 'Saving' })).toBeDisabled();
  pending.resolve(connectionAnswer(connectionSnapshot()));
  await vi.waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

test('the pressed Save keeps focus while a save runs and after it fails', async () => {
  const pending = Promise.withResolvers<Awaited<ReturnType<ConnectToolDialogProps['onSave']>>>();
  const h = mountSettingsSection(() => <HeldSaveDialog save={() => pending.promise} />);
  const dialog = await screen.findByRole('dialog');
  const saveButton = within(dialog).getByRole('button', { name: 'Save changes' });
  await h.user.click(saveButton);
  await within(dialog).findByRole('button', { name: 'Saving' });
  await new Promise(requestAnimationFrame);
  await new Promise(requestAnimationFrame);
  expect(saveButton).toHaveFocus();
  pending.reject(new Error('desktop bridge closed'));
  await within(dialog).findByRole('alert');
  expect(saveButton).toHaveFocus();
});

test('a replacement warning describes its checkbox and names the entry it replaces', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'foreign-replaceable' },
    'codex/skill/user/skill-bundle-copy': { state: 'foreign' },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  const checkbox = within(dialog).getByRole('checkbox', { name: 'Global MCP server' });
  expect(checkbox).not.toBeChecked();
  expect(checkbox).toHaveAccessibleDescription(/Turning it on replaces it\./);
  expect(within(dialog).getByRole('button', { name: 'Why Skill needs attention' })).toBeVisible();
  await h.user.hover(
    within(dialog).getByRole('button', { name: 'Why Global MCP server needs attention' }),
  );
  expect(
    await screen.findByText(
      'Replaces the existing OpenKnowledge entry in this file. Other servers in the file are left alone.',
    ),
  ).toBeVisible();
});

test('a missing config file leaves its part disabled and explains how to create it', async () => {
  const snapshot = connectionSnapshot(['codex'], {
    'codex/mcp/user/config-entry': { state: 'structural-na' },
  });
  const h = mountSettingsSection(() => (
    <ConnectToolDialog
      connection={connectionFor(snapshot)}
      open
      onOpenChange={() => {}}
      onSave={async () => connectionAnswer(snapshot)}
    />
  ));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('checkbox', { name: 'Global MCP server' })).toBeDisabled();
  const tip = await tipReachedFrom(
    h,
    within(dialog).getByRole('checkbox', { name: 'Skill' }),
    BACK,
  );
  expect(tip).toHaveAccessibleName('More information about Global MCP server');
  expect(
    await screen.findByText(
      'This agent has no file of this kind on this device yet. Open the agent once, then check again.',
    ),
  ).toBeVisible();
});

test('a shared setup with several tools widens removal only after Remove for all', async () => {
  const snapshot = connectionSnapshot(['codex', 'copilot', 'openclaw'], {
    'codex/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['copilot', 'openclaw'],
    },
    'copilot/skill/user/skill-bundle-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'openclaw'],
    },
    'openclaw/skill/user/central-store-copy': {
      state: 'satisfied',
      sharedWith: ['codex', 'copilot'],
    },
  });
  const requests: ApplyIntent[][] = [];
  const { connection, onSave } = plannedWriter(snapshot, requests);
  const h = mountSettingsSection(() => (
    <ConnectToolDialog connection={connection} open onOpenChange={() => {}} onSave={onSave} />
  ));
  const dialog = await screen.findByRole('dialog');
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Skill' }));
  await h.user.click(within(dialog).getByRole('checkbox', { name: 'Global MCP server' }));
  await h.user.click(within(dialog).getByRole('button', { name: 'Save changes' }));
  const widen = await within(dialog).findByRole('button', { name: 'Remove for all' });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toHaveLength(2);
  expect(requests[0]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'present' },
    ]),
  );
  expect(
    within(dialog).getByText(/Removing it here removes it for GitHub Copilot and OpenClaw too/),
  ).toBeVisible();
  expect(
    within(dialog).getByText(
      /^Removes it for Codex, GitHub Copilot,? and OpenClaw\. 1 added · \d+ removed$/,
    ),
  ).toBeVisible();
  await h.user.click(widen);
  expect(requests).toHaveLength(2);
  expect(requests[1]).toHaveLength(4);
  expect(requests[1]).toEqual(
    expect.arrayContaining([
      { satisfierId: 'codex/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'codex/mcp/user/config-entry', desired: 'present' },
      { satisfierId: 'copilot/skill/user/skill-bundle-copy', desired: 'absent' },
      { satisfierId: 'openclaw/skill/user/central-store-copy', desired: 'absent' },
    ]),
  );
});
