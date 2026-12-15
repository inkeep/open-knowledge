import type { OkIntegrationsStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { screen, within } from '@testing-library/react';
import { useState } from 'react';
import { beforeEach, expect, test, vi } from 'vitest';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { SettingsSectionStack } from '@/settings/kit/settings-section-layout';
import { AgentToolsSection, type AgentToolsSectionProps } from './AgentToolsSection';
import { connectionAnswer, connectionSnapshot } from './agent-connections.test-helper';
import { TerminalCommandSection, type TerminalCommandSectionProps } from './TerminalCommandSection';

const BASE_PATH = {
  shellDetected: true,
  rcFilesToTouch: ['~/.zshrc'],
  commandName: 'openknowledge-cloud',
};
function status(
  path: OkIntegrationsStatus['path'] = { ...BASE_PATH, state: 'not-installed' },
): OkIntegrationsStatus {
  return { available: true, detectedEditorIds: [], editors: [], skills: [], path };
}

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' } });
  return () => vi.unstubAllGlobals();
});

test('a rejected desktop status read logs the cause and leaves the terminal command hidden', async ({
  onTestFinished,
}) => {
  const failure = new Error('desktop bridge closed');
  const pending = Promise.withResolvers<OkIntegrationsStatus>();
  const readStatus = vi.fn(() => pending.promise);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  vi.stubGlobal('okDesktop', {
    ...window.okDesktop,
    integrations: { status: readStatus },
  });

  mountSettingsSection(() => <TerminalCommandSection />);
  expect(readStatus).toHaveBeenCalled();
  pending.reject(failure);

  await expect
    .poll(() => warn.mock.calls)
    .toContainEqual([expect.stringMatching(/terminal command status/i), failure]);
  expect(screen.queryByRole('region', { name: 'Terminal command' })).toBeNull();
});

test.each([
  ['not-installed', 'Not added', 'Add openknowledge-cloud to PATH', true, 'Added'],
  ['installed', 'Added', 'Remove openknowledge-cloud from PATH', false, 'Not added'],
] as const)(
  'the Cloud command starts %s and its action updates the status',
  async (state, label, action, enabled, after) => {
    const writes: boolean[] = [];
    const h = mountSettingsSection(() => (
      <TerminalCommandSection
        readStatus={async () => status({ ...BASE_PATH, state })}
        setEnabled={async (next) => {
          writes.push(next);
          return {
            ok: true,
            status: status({ ...BASE_PATH, state: next ? 'installed' : 'not-installed' }),
          };
        }}
      />
    ));
    expect(await screen.findByText(label)).toBeVisible();
    const section = screen.getByRole('region', { name: 'Terminal command' });
    expect(within(section).getByText('openknowledge-cloud')).toBeVisible();
    if (state === 'not-installed') {
      expect(within(section).getByText(/Adds a managed block to/)).toBeVisible();
      expect(within(section).getByText('~/.zshrc')).toBeVisible();
    }
    await h.user.click(screen.getByRole('button', { name: action }));
    expect(writes).toEqual([enabled]);
    expect(await screen.findByText(after)).toBeVisible();
  },
);

test('an added command stays removable when no shell is detected', async () => {
  mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status({ ...BASE_PATH, shellDetected: false, state: 'installed' })}
      setEnabled={async () => ({ ok: true, status: status() })}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Terminal command' });
  expect(
    within(section).getByRole('button', { name: 'Remove openknowledge-cloud from PATH' }),
  ).toBeVisible();
});

const OUTDATED = [
  {
    name: 'pending',
    shows: 'reports the affected file',
    path: { ...BASE_PATH, state: 'pending', pendingRcFiles: ['~/.bashrc'] },
    affected: ['~/.bashrc'],
  },
  {
    name: 'outdated',
    shows: 'reports the affected file',
    path: { ...BASE_PATH, state: 'outdated', outdatedRcFiles: ['~/.bashrc'] },
    affected: ['~/.bashrc'],
  },
  {
    name: 'broken link',
    shows: 'names no file',
    path: { ...BASE_PATH, state: 'installed', needsFix: true },
    affected: [],
  },
] as const;

test.each(OUTDATED)('$name offers Update and $shows', async ({ path, affected }) => {
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status(path)}
      setEnabled={async (enabled) => {
        writes.push(enabled);
        return { ok: true, status: status({ ...BASE_PATH, state: 'installed' }) };
      }}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Terminal command' });
  const update = await within(section).findByRole('button', {
    name: 'Update openknowledge-cloud on PATH',
  });
  const files = (update.getAttribute('aria-describedby') ?? '')
    .split(' ')
    .map((id) => document.getElementById(id))
    .flatMap((element) =>
      element === null ? [] : [...element.querySelectorAll('code')].map((code) => code.textContent),
    );
  expect(within(section).getByText('Outdated')).toBeVisible();
  expect(files).toEqual(affected);
  await h.user.click(update);
  expect(writes).toEqual([true]);
  expect(await within(section).findByText('Added')).toBeVisible();
  expect(within(section).queryByText('Outdated')).toBeNull();
});

test.each(OUTDATED)('$name can be removed and focuses Add afterward', async ({ path }) => {
  const writes: boolean[] = [];
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status(path)}
      setEnabled={async (enabled) => {
        writes.push(enabled);
        return { ok: true, status: status() };
      }}
    />
  ));
  await screen.findByText('Outdated');
  await h.user.click(screen.getByRole('button', { name: 'Remove openknowledge-cloud from PATH' }));
  expect(writes).toEqual([false]);
  expect(await screen.findByText('Not added')).toBeVisible();
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
});

test.each([
  ['Add', { ...BASE_PATH, state: 'not-installed' }, 'Add openknowledge-cloud to PATH'],
  ['Remove', { ...BASE_PATH, state: 'installed' }, 'Remove openknowledge-cloud from PATH'],
  [
    'Update',
    { ...BASE_PATH, state: 'pending', pendingRcFiles: ['~/.zshrc'] },
    'Update openknowledge-cloud on PATH',
  ],
] as const)(
  '%s shows the returned failure and leaves the command available to try again',
  async (_name, path, label) => {
    const h = mountSettingsSection(() => (
      <TerminalCommandSection
        readStatus={async () => status(path)}
        setEnabled={async () => ({
          ok: false,
          error: 'Cannot write ~/.zshrc',
          status: status(path),
        })}
      />
    ));
    await h.user.click(await screen.findByRole('button', { name: label }));
    const section = screen.getByRole('region', { name: 'Terminal command' });
    await expectFailureFeedback(h, section, 'Cannot write ~/.zshrc');
    expect(within(section).getByRole('button', { name: label })).toBeEnabled();
  },
);

async function expectFailureFeedback(
  h: ReturnType<typeof mountSettingsSection>,
  section: HTMLElement,
  cause: string,
) {
  const alert = await within(section).findByRole('alert');
  expect(alert.textContent).toBe("Couldn't change the terminal command.");
  expect(within(section).getAllByRole('alert')).toHaveLength(1);
  expect(within(section).queryByText(cause)).toBeNull();
  const toasts = screen.getByRole('region', { name: /Notifications/ });
  expect(await within(toasts).findByText("Couldn't change the terminal command.")).toBeVisible();
  await h.user.click(within(section).getByRole('button', { name: 'Show details' }));
  expect(within(section).getByText(cause)).toBeVisible();
}

test('a rejected change reports its cause and leaves Add usable', async () => {
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status()}
      setEnabled={async () => {
        throw new Error('access denied');
      }}
    />
  ));
  await h.user.click(
    await screen.findByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
  const section = screen.getByRole('region', { name: 'Terminal command' });
  await expectFailureFeedback(h, section, 'access denied');
  expect(
    within(section).getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  ).toBeEnabled();
});

test('the pressed command button keeps focus while the change waits and sends no duplicate', async () => {
  const pending =
    Promise.withResolvers<
      Awaited<ReturnType<NonNullable<TerminalCommandSectionProps['setEnabled']>>>
    >();
  let writes = 0;
  const h = mountSettingsSection(() => (
    <TerminalCommandSection
      readStatus={async () => status({ ...BASE_PATH, state: 'installed' })}
      setEnabled={() => {
        writes++;
        return pending.promise;
      }}
    />
  ));
  const remove = await screen.findByRole('button', {
    name: 'Remove openknowledge-cloud from PATH',
  });
  await h.user.click(remove);
  expect(document.activeElement).toBe(remove);
  expect(remove).toBeDisabled();
  await h.user.keyboard('{Enter}{Enter}');
  expect(writes).toBe(1);
  expect(document.activeElement).toBe(remove);
  pending.resolve({ ok: true, status: status() });
  await screen.findByText('Not added');
  expect(document.activeElement).toBe(
    screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }),
  );
});

function CommandAndTools({
  readStatus,
  setEnabled,
  readConnections,
}: {
  readonly readStatus: NonNullable<TerminalCommandSectionProps['readStatus']>;
  readonly setEnabled: NonNullable<TerminalCommandSectionProps['setEnabled']>;
  readonly readConnections: NonNullable<AgentToolsSectionProps['applyConnections']>;
}) {
  const [refreshKey, setRefreshKey] = useState(0);
  return (
    <SettingsSectionStack>
      <TerminalCommandSection
        readStatus={readStatus}
        setEnabled={setEnabled}
        onChanged={() => setRefreshKey((key) => key + 1)}
      />
      <AgentToolsSection
        refreshKey={refreshKey}
        applyConnections={readConnections}
        installed={{ apps: {}, clis: {} }}
      />
    </SettingsSectionStack>
  );
}

test('adding the command rechecks the tools and enables their existing Skill route', async () => {
  let enabled = false;
  let reads = 0;
  const readConnections: NonNullable<AgentToolsSectionProps['applyConnections']> = async () => {
    reads++;
    return connectionAnswer(
      connectionSnapshot(['codex'], {
        'codex/skill/user/skill-bundle-copy': { state: 'satisfied' },
        'codex/cli/user/cli-route': enabled
          ? { state: 'satisfied', strictness: ['command_functional'] }
          : { state: 'absent' },
      }),
    );
  };
  const readStatus = async () => status();
  const setEnabled: NonNullable<TerminalCommandSectionProps['setEnabled']> = async (next) => {
    enabled = next;
    return { ok: true, status: status({ ...BASE_PATH, state: 'installed' }) };
  };
  const h = mountSettingsSection(() => (
    <CommandAndTools
      readStatus={readStatus}
      setEnabled={setEnabled}
      readConnections={readConnections}
    />
  ));
  const codex = await screen.findByRole('group', { name: 'Codex' });
  expect(within(codex).getByText('Not connected')).toBeVisible();
  await h.user.click(screen.getByRole('button', { name: 'Add openknowledge-cloud to PATH' }));
  expect(await within(codex).findByText('Connected')).toBeVisible();
  expect(reads).toBe(2);
  await h.user.click(within(codex).getByRole('button', { name: 'Manage Codex' }));
  const dialog = await screen.findByRole('dialog', { name: 'Codex' });
  expect(within(dialog).getByText('CLI + Skill')).toBeVisible();
});
