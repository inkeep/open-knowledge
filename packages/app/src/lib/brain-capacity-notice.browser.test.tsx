import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { useBrainCapacityNotice } from './brain-capacity-notice';
import { brainPrincipalFor } from './brain-role-principal.test-helper';
import { markDocRefusedForStorage, resetBrainStorageStoreForTests } from './brain-storage-store';

vi.mock('@/lib/data/resource', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/data/resource')>()),
  useResource: () => undefined,
}));

const PERSON = 'principal-capacity-reader';

const viewer = brainPrincipalFor('viewer', PERSON);
const editor = brainPrincipalFor('editor', PERSON);

function CapacityNotice() {
  const notice = useBrainCapacityNotice();
  return <output>{notice === null ? 'no notice' : `notice: ${notice.kind}`}</output>;
}

function openFullCloudBrain(first: Principal) {
  const meta = document.createElement('meta');
  meta.name = LAUNCHER_SHELL_META_NAME;
  meta.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.append(meta);
  onTestFinished(() => meta.remove());
  setBrowserBrainId('brn_capacity_reader');
  bindBrowserBrainPrincipal(first);
  markDocRefusedForStorage('handbook/notes');
  render(<CapacityNotice />);
}

afterEach(() => {
  cleanup();
  act(() => setBrowserBrainId(null));
  resetBrainStorageStoreForTests();
});

test('the full-brain notice appears when a re-read hint first says this person can edit', () => {
  openFullCloudBrain(viewer);
  expect(screen.getByRole('status').textContent).toBe('no notice');

  act(() => {
    bindBrowserBrainPrincipal(editor);
  });

  expect(screen.getByRole('status').textContent).toBe('notice: full');
});

test('the full-brain notice goes when a re-read hint says this person can no longer edit', () => {
  openFullCloudBrain(editor);
  expect(screen.getByRole('status').textContent).toBe('notice: full');

  act(() => {
    bindBrowserBrainPrincipal(viewer);
  });

  expect(screen.getByRole('status').textContent).toBe('no notice');
});
