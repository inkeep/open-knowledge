import type { HandoffOutcome, HandoffTarget } from '@inkeep/openknowledge-core';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { I18nProvider } from '@lingui/react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { ApplyAgentConnectionsResult } from '@/lib/agent-connections';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { i18n } from '@/lib/i18n';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import {
  deviceSettingsRequestMethods,
  unreadableDeviceSettingsResponse,
} from '@/settings/root/device-settings-response.test-helper';
import { terminalAgentSnapshot } from '../terminal-agent-connections.test-helper';
import { ExternalHandoffGateProvider, useExternalHandoffGate } from './ExternalHandoffGate';

vi.mock('@/lib/handoff/telemetry', () => ({ recordHandoff: async () => undefined }));

const LOCAL_BRAIN = '11111111-2222-4333-8444-555555555555';
const OTHER_LOCAL_BRAIN = '6fa459ea-ee8a-4ca4-894e-db77e160355e';

function showLocalBrain(id: string): void {
  const brainId = parseDeviceBrainId(id);
  if (brainId === undefined) throw new Error('the fixture brain id was refused');
  act(() => switchBrainScope({ brainPath: null }));
  act(() =>
    enterBrain({
      brain: { host: 'device', brainId },
      server: 'http://127.0.0.1:4100',
    }),
  );
}

function needsSetup(): ApplyAgentConnectionsResult {
  return {
    ok: true,
    report: { actions: [], conflicts: [], withheld: [] },
    snapshot: terminalAgentSnapshot(),
  };
}

function GateHarness({
  rawDispatch,
  target,
}: {
  rawDispatch: () => Promise<HandoffOutcome>;
  target: HandoffTarget;
}) {
  const gate = useExternalHandoffGate();
  return (
    <Button
      onClick={() =>
        void gate.dispatch(target, rawDispatch, {
          projectDir: '/project',
          installState: { installed: true, lastChecked: 1 },
        })
      }
    >
      Open {target}
    </Button>
  );
}

function renderGate(
  applyConnections: () => Promise<ApplyAgentConnectionsResult>,
  children: ReactNode,
) {
  const device = createDeviceSettingsFixture();
  render(
    <I18nProvider i18n={i18n}>
      <device.Wrapper>
        <TooltipProvider>
          <ExternalHandoffGateProvider applyConnections={applyConnections}>
            {children}
          </ExternalHandoffGateProvider>
          <BaseToaster />
        </TooltipProvider>
      </device.Wrapper>
    </I18nProvider>,
  );
  return {
    endpoint: device.endpoint,
    skipped: async () =>
      (await device.settings.get(undefined)).settings['agents.skipSetupPrompt']?.value,
  };
}

async function skipSetupFor(label: string, dispatched: () => number): Promise<void> {
  const before = dispatched();
  await userEvent.click(screen.getByRole('button', { name: `Open ${label}` }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByRole('group', { name: 'This Mac' })).toBeTruthy();
  await userEvent.click(
    screen.getByRole('checkbox', { name: "Don't ask again for Cursor on this Mac" }),
  );
  await userEvent.click(screen.getByRole('button', { name: 'Open Cursor' }));
  await waitFor(() => expect(dispatched()).toBe(before + 1));
}

beforeEach(() => {
  vi.stubGlobal('okDesktop', { config: { mcpLauncher: 'cloud' }, platform: 'darwin' });
});

afterEach(() => {
  act(() => switchBrainScope({ brainPath: null }));
  vi.unstubAllGlobals();
});

describe('ExternalHandoffGate', () => {
  test("Don't ask again skips setup for that app on this device, in every brain", async () => {
    showLocalBrain(LOCAL_BRAIN);
    const applyConnections = vi.fn(async () => needsSetup());
    const rawDispatch = vi.fn(async () => ({ ok: true as const }));
    const gate = renderGate(
      applyConnections,
      <GateHarness rawDispatch={rawDispatch} target="cursor" />,
    );

    await skipSetupFor('cursor', () => rawDispatch.mock.calls.length);
    await waitFor(async () => expect(await gate.skipped()).toEqual(['cursor']));

    showLocalBrain(OTHER_LOCAL_BRAIN);
    await userEvent.click(screen.getByRole('button', { name: 'Open cursor' }));

    await waitFor(() => expect(rawDispatch).toHaveBeenCalledTimes(2));
    expect(applyConnections).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('skipping one app still asks for a different app in the same brain', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const applyConnections = vi.fn(async () => needsSetup());
    const rawDispatch = vi.fn(async () => ({ ok: true as const }));
    renderGate(
      applyConnections,
      <>
        <GateHarness rawDispatch={rawDispatch} target="cursor" />
        <GateHarness rawDispatch={rawDispatch} target="claude-code" />
      </>,
    );

    await skipSetupFor('cursor', () => rawDispatch.mock.calls.length);

    await userEvent.click(screen.getByRole('button', { name: 'Open claude-code' }));
    expect((await screen.findByRole('dialog')).textContent).toContain('Claude');
    expect(applyConnections).toHaveBeenCalledTimes(2);
  });

  test('opening without selecting skip asks again next time', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const applyConnections = vi.fn(async () => needsSetup());
    const rawDispatch = vi.fn(async () => ({ ok: true as const }));
    const gate = renderGate(
      applyConnections,
      <GateHarness rawDispatch={rawDispatch} target="cursor" />,
    );

    await userEvent.click(screen.getByRole('button', { name: 'Open cursor' }));
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('button', { name: 'Open Cursor' }));
    await waitFor(() => expect(rawDispatch).toHaveBeenCalledTimes(1));

    await userEvent.click(screen.getByRole('button', { name: 'Open cursor' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(applyConnections).toHaveBeenCalledTimes(2);
    expect(await gate.skipped()).toEqual([]);
  });

  test('cancel after selecting skip still asks next time', async () => {
    showLocalBrain(LOCAL_BRAIN);
    const applyConnections = vi.fn(async () => needsSetup());
    const rawDispatch = vi.fn(async () => ({ ok: true as const }));
    renderGate(applyConnections, <GateHarness rawDispatch={rawDispatch} target="cursor" />);

    await userEvent.click(screen.getByRole('button', { name: 'Open cursor' }));
    await screen.findByRole('dialog');
    await userEvent.click(screen.getByRole('checkbox', { name: /Don't ask again/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await userEvent.click(screen.getByRole('button', { name: 'Open cursor' }));
    expect(await screen.findByRole('dialog')).toBeTruthy();
    expect(applyConnections).toHaveBeenCalledTimes(2);
    expect(rawDispatch).not.toHaveBeenCalled();
  });

  test("a refused save of Don't ask again says so once and still opens the app", async () => {
    showLocalBrain(LOCAL_BRAIN);
    const applyConnections = vi.fn(async () => needsSetup());
    const rawDispatch = vi.fn(async () => ({ ok: true as const }));
    const gate = renderGate(
      applyConnections,
      <GateHarness rawDispatch={rawDispatch} target="cursor" />,
    );
    gate.endpoint.answerLocal('device.settings.update', () =>
      unreadableDeviceSettingsResponse('The agents group is not a mapping.'),
    );

    await skipSetupFor('cursor', () => rawDispatch.mock.calls.length);

    const notSaved = 'Your change was not saved. Try again in a moment.';
    expect(await screen.findByText(notSaved)).toBeVisible();
    expect(screen.getAllByText(notSaved)).toHaveLength(1);
    expect(rawDispatch).toHaveBeenCalledTimes(1);
    expect(deviceSettingsRequestMethods(gate.endpoint).slice(-2)).toEqual(['PATCH', 'GET']);
    expect(await gate.skipped()).toEqual([]);
  });
});
