import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import { act, screen, within } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { AgentConnectionAddressesSection } from './AgentConnectionAddressesSection';

const logPath = '/synthetic/background-host.log';

beforeEach(() => {
  vi.stubGlobal('okDesktop', { cliCommandName: 'openknowledge-cloud' });
  return () => vi.unstubAllGlobals();
});

function shownAddress(section: HTMLElement, address: string) {
  return within(section).queryByText(
    (_, element) =>
      element !== null &&
      element.textContent === address &&
      [...element.children].every((child) => child.textContent !== address),
  );
}

function backgroundProcessAt(first: BackgroundHostStatus) {
  let status = first;
  const listeners = new Set<() => void>();
  return {
    current: () => status,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    change: (next: BackgroundHostStatus) => {
      status = next;
      for (const listener of listeners) listener();
    },
  };
}

test('the Cloud address shows when the host supplies its origin', async () => {
  mountSettingsSection(() => (
    <AgentConnectionAddressesSection
      origin="https://app.example.com"
      backgroundProcess={null}
      readAddresses={async () => null}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Connect an AI tool' });
  expect(within(section).getByText('Cloud connection')).toBeVisible();
  expect(within(section).queryByText('On this computer')).toBeNull();
  expect(
    within(section).getByText("Paste an MCP address into your AI tool's connector settings."),
  ).toBeVisible();
  expect(shownAddress(section, 'app.example.com/mcp')).toBeVisible();
  expect(within(section).getByRole('button', { name: 'Copy Cloud MCP address' })).toBeVisible();
});

test('a process that could not start offers the product address and a status change refreshes availability', async () => {
  const background = backgroundProcessAt('could-not-start');
  let localMcpUrl: string | null = 'http://127.0.0.1:4100/mcp';
  mountSettingsSection(() => (
    <AgentConnectionAddressesSection
      origin="https://app.example.com"
      backgroundProcess={background}
      readAddresses={async () => ({ localMcpUrl, cloudMcpUrl: null, logPath })}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Connect an AI tool' });
  expect(shownAddress(section, 'app.example.com/mcp')).toBeVisible();
  expect(shownAddress(section, '127.0.0.1:24819/mcp')).toBeVisible();
  expect(within(section).getByRole('button', { name: 'Copy MCP URL' })).toBeVisible();
  expect(within(section).getByText('On this computer')).toBeVisible();
  expect(within(section).getByText('Local and Cloud brains')).toBeVisible();
  expect(within(section).queryByText('Works only while OpenKnowledge is running')).toBeNull();
  expect(within(section).queryByRole('button', { name: /Start/ })).toBeNull();
  localMcpUrl = null;
  act(() => background.change('running'));
  expect(await within(section).findByText('MCP address unavailable on this device')).toBeVisible();
  expect(within(section).getByText('On this computer')).toBeVisible();
  expect(within(section).getByText('Local and Cloud brains')).toBeVisible();
  expect(shownAddress(section, '127.0.0.1:24819/mcp')).toBeNull();
  expect(within(section).queryByRole('button', { name: 'Copy MCP URL' })).toBeNull();
  expect(shownAddress(section, 'app.example.com/mcp')).toBeVisible();
});

test('returning to the window restores the Dev product address once it is available', async () => {
  vi.stubGlobal('okDesktop', { cliCommandName: 'openknowledge-dev' });
  let localMcpUrl: string | null = null;
  mountSettingsSection(() => (
    <AgentConnectionAddressesSection
      backgroundProcess={backgroundProcessAt('running')}
      readAddresses={async () => ({ localMcpUrl, cloudMcpUrl: null, logPath })}
    />
  ));
  const section = await screen.findByRole('region', { name: 'Connect an AI tool' });
  expect(await within(section).findByText('MCP address unavailable on this device')).toBeVisible();
  expect(within(section).getByText('Local and Cloud brains')).toBeVisible();
  expect(within(section).queryByRole('status')).toBeNull();
  expect(within(section).queryByRole('button')).toBeNull();
  expect(within(section).getByText('On this computer')).toBeVisible();
  expect(within(section).queryByText(/Paste an MCP address/)).toBeNull();
  expect(within(section).queryByText('Cloud connection')).toBeNull();
  localMcpUrl = 'http://127.0.0.1:4100/mcp';
  act(() => {
    window.dispatchEvent(new Event('focus'));
  });
  expect(await within(section).findByRole('button', { name: 'Copy MCP URL' })).toBeVisible();
  expect(within(section).getByText('Local and Cloud brains')).toBeVisible();
  expect(shownAddress(section, '127.0.0.1:24820/mcp')).toBeVisible();
  expect(within(section).getByRole('button', { name: 'Copy MCP URL' })).toBeVisible();
  expect(shownAddress(section, '127.0.0.1:4100/mcp')).toBeNull();
});

test('device mode remains visible before the first host status', async () => {
  mountSettingsSection(() => (
    <AgentConnectionAddressesSection origin={null} backgroundProcess={null} />
  ));
  expect(screen.getByText('Connection mode')).toBeVisible();
  expect(screen.getByText('Local brains only')).toBeVisible();
  expect(
    screen.getByText(
      'Set OK_CLOUD_ORIGIN, then quit OpenKnowledge-OSS completely, including the menu bar or tray icon, and reopen to connect Cloud',
    ),
  ).toBeVisible();
  expect(screen.queryByRole('button')).toBeNull();
});
test('device mode hides the copy button when the port is occupied', async () => {
  mountSettingsSection(() => (
    <AgentConnectionAddressesSection
      origin={null}
      backgroundProcess={backgroundProcessAt('running')}
      readAddresses={async () => ({ localMcpUrl: null, cloudMcpUrl: null, logPath })}
    />
  ));
  expect(await screen.findByText('MCP address unavailable on this device')).toBeVisible();
  expect(screen.queryByText('Local and Cloud brains')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});
