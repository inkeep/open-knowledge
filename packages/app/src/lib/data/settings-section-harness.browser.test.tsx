import { focusManager, onlineManager } from '@tanstack/react-query';
import { screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { Input } from '@/components/ui/input';
import { getBrainScope } from '@/lib/brain-scope';
import { mountSettingsSection } from './settings-section-harness.test-helper';

const SCOPE_AT_LOAD = getBrainScope();
const FOCUSED_AT_LOAD = focusManager.isFocused();
const WORKSPACE_ID = 'ws_acme';

function ProbeSection({ brainPath }: { readonly brainPath: string | null }) {
  return (
    <section aria-label={`Settings for ${brainPath ?? 'no project'}`}>
      <Input aria-label="Draft" defaultValue="" />
    </section>
  );
}

describe('the settings section harness', () => {
  test.for(['first', 'second'])('the %s test in a file starts from fresh state', async () => {
    expect(getBrainScope()).toEqual(SCOPE_AT_LOAD);
    expect(focusManager.isFocused()).toBe(FOCUSED_AT_LOAD);
    expect(onlineManager.isOnline()).toBe(true);
    expect(vi.isFakeTimers()).toBe(false);
    expect(localStorage.getItem('settings-harness-probe')).toBeNull();

    const harness = mountSettingsSection(
      ({ brainPath }) => <ProbeSection brainPath={brainPath} />,
      {
        brainPath: '/acme/docs',
        workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
        brains: [
          {
            brainId: '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c',
            workspaceId: WORKSPACE_ID,
            name: 'Docs',
            alias: 'docs',
          },
          {
            brainId: '7c1d9e2f-3a4b-4c5d-8e6f-0a1b2c3d4e5f',
            workspaceId: WORKSPACE_ID,
            name: 'Guides',
            alias: 'guides',
          },
        ],
      },
    );
    expect(screen.getByRole('region', { name: 'Settings for /acme/docs' })).toBeTruthy();

    await harness.user.type(screen.getByRole('textbox', { name: 'Draft' }), 'unsent');
    harness.switchBrain('/acme/guides');
    expect(getBrainScope().brainPath).toBe('/acme/guides');
    expect(screen.getByRole('region', { name: 'Settings for /acme/guides' })).toBeTruthy();
    expect(screen.getByRole('textbox', { name: 'Draft' })).toHaveProperty('value', '');

    focusManager.setFocused(!FOCUSED_AT_LOAD);
    onlineManager.setOnline(false);
    localStorage.setItem('settings-harness-probe', 'left behind');
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    expect(vi.isFakeTimers()).toBe(true);
  });
});
