import { render, screen } from '@testing-library/react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { queryClient } from '@/lib/data/query-client';
import { createDeviceSettingsFixture } from '@/settings/root/device-settings-fixture.test-helper';
import { useSetting } from '@/settings/root/use-setting';
import { getEnabledOverrides, terminalEnabledKey, useEnabledOverrides } from './enabled-agents';

function HideCodex() {
  const menus = useSetting('agents.inMenus', { setting: 'Codex CLI', completionNotice: 'feature' });
  const overrides = useEnabledOverrides();
  return (
    <>
      <Button onClick={() => menus.set({ ...menus.value, [terminalEnabledKey('codex')]: false })}>
        Hide Codex
      </Button>
      <output>{JSON.stringify(overrides)}</output>
    </>
  );
}

test('agents.inMenus is kept by this device and read back through the settings root', async () => {
  onTestFinished(() => queryClient.clear());
  const device = createDeviceSettingsFixture(queryClient);
  render(
    <device.Wrapper>
      <HideCodex />
    </device.Wrapper>,
  );
  expect(await screen.findByText('{}')).toBeVisible();

  await userEvent.click(screen.getByRole('button', { name: 'Hide Codex' }));

  expect(await screen.findByText('{"terminal:codex":false}')).toBeVisible();
  await vi.waitFor(async () =>
    expect((await device.settings.get(undefined)).settings['agents.inMenus']?.value).toEqual({
      'terminal:codex': false,
    }),
  );
  expect(getEnabledOverrides()).toEqual({ 'terminal:codex': false });
});
