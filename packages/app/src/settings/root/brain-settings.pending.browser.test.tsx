import { act, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import {
  cloudBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { useBrainTrash } from './use-brain-trash';
import { useSetting } from './use-setting';

const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

function Reader() {
  const { state } = useSetting('validation.links');
  const trash = useBrainTrash();
  return <output data-testid="brain-reads" data-settings={state} data-trash={trash.status} />;
}

afterEach(() => {
  presentPendingBrain(null);
});

test('a Brain still being set up is not asked for its settings or trash, and is asked once setup finishes', async () => {
  presentPendingBrain(BRAIN_ID);
  const { fake } = mountSettingsSection(() => <Reader />, {
    brain: cloudBrainIdentity(BRAIN_ID),
    workspaces: [{ workspaceId: 'ws_acme', name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      { brainId: BRAIN_ID, workspaceId: 'ws_acme', name: 'Docs', alias: 'docs', role: 'editor' },
    ],
  });
  const reads = screen.getByTestId('brain-reads');
  expect(reads).toHaveAttribute('data-settings', 'loading');
  expect(reads).toHaveAttribute('data-trash', 'pending');
  const brainReads = () =>
    fake.requests
      .map(({ operation }) => operation)
      .filter(
        (operation) => operation === 'brains.settings.get' || operation === 'brains.trash.list',
      )
      .sort();
  expect(brainReads()).toEqual([]);

  act(() => presentPendingBrain(null));

  await vi.waitFor(() => {
    expect(reads).toHaveAttribute('data-settings', 'current');
    expect(reads).toHaveAttribute('data-trash', 'success');
  });
  expect(brainReads()).toEqual(['brains.settings.get', 'brains.trash.list']);
});
