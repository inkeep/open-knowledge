import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { markPageAsCloudWeb } from '@/cloud-web/cloud-web-shell.test-helper';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from '@/lib/app-update-required';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainId,
  setBrowserBrainName,
} from '@/lib/brain-capabilities';
import {
  brainPrincipalFor,
  brainPrincipalInReadOnlyWorkspace,
} from '@/lib/brain-role-principal.test-helper';
import { subscribeToCreateTopLevelFile } from '@/lib/create-file-events';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const rig = vi.hoisted(() => ({ documentPaths: ['welcome'] }));

vi.mock('@/lib/documents-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-fetch')>()),
  fetchDocumentListShared: () =>
    Promise.resolve({
      entries: rig.documentPaths.map((documentPath) => ({
        kind: 'document',
        documentPath,
        docExt: '.md',
        path: `${documentPath}.md`,
        size: 12,
        modified: new Date().toISOString(),
        isSymlink: false,
        targetPath: null,
      })),
      request: 1,
      listed: null,
    }),
}));

const { EmptyEditorState: EmptyEditor } = await import('./EmptyEditorState');
const { PageListProvider } = await import('./PageListContext');

function EmptyEditorState() {
  return (
    <PageListProvider>
      <EmptyEditor />
    </PageListProvider>
  );
}

beforeEach(() => {
  rig.documentPaths = ['welcome'];
  const marker = markPageAsCloudWeb();
  onTestFinished(() => marker.remove());
});

afterEach(() => {
  cleanup();
  resetAppUpdateRequiredForTests();
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  setBrowserBrainId(null);
});

function openCloudBrain(agentThreads = false) {
  setBrainRuntime(true);
  setAdvertisedServerCapabilities({
    brainCapabilities: { localFs: false, localGit: false },
    agentThreads,
  });
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  setBrowserBrainName('Handbook');
}

function offersToCreate() {
  return (
    screen.queryByRole('button', { name: /file/i }) !== null ||
    screen.queryByRole('textbox') !== null
  );
}

describe('a Cloud brain with no tabs open, for someone who cannot edit it', () => {
  test.each([
    { who: 'a Brain Viewer', principal: brainPrincipalFor('viewer'), agentThreads: false },
    {
      who: 'a Brain Viewer where agent chats run',
      principal: brainPrincipalFor('viewer'),
      agentThreads: true,
    },
    {
      who: 'a Brain Editor in a read-only workspace',
      principal: brainPrincipalInReadOnlyWorkspace('editor'),
      agentThreads: false,
    },
  ])('$who sees the brain name and recent files, and nothing to create with', async (person) => {
    openCloudBrain(person.agentThreads);
    bindBrowserBrainPrincipal(person.principal);
    renderWithI18n(<EmptyEditorState />);

    expect(await screen.findByRole('link', { name: /^welcome/ })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Handbook' })).toBeTruthy();
    expect(offersToCreate()).toBe(false);
  });

  test('an empty brain shows only its name', async () => {
    rig.documentPaths = [];
    openCloudBrain();
    bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
    renderWithI18n(<EmptyEditorState />);

    expect(await screen.findByRole('heading', { name: 'Handbook' })).toBeTruthy();
    expect(screen.queryByText('Jump back in')).toBeNull();
    expect(offersToCreate()).toBe(false);
  });
});

describe('a Cloud brain with no tabs open, for a Brain Editor', () => {
  test('New file starts a file', async () => {
    const started = vi.fn();
    onTestFinished(subscribeToCreateTopLevelFile(started));
    openCloudBrain();
    bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
    renderWithI18n(<EmptyEditorState />);

    await userEvent.click(await screen.findByRole('button', { name: 'New file' }));

    expect(started).toHaveBeenCalledTimes(1);
  });

  test('does not become the view-only tab while an app update is required', async () => {
    openCloudBrain();
    bindBrowserBrainPrincipal(brainPrincipalFor('editor'));
    renderWithI18n(<EmptyEditorState />);
    const newFile = await screen.findByRole('button', { name: 'New file' });

    act(() => reportAppUpdateRequired({ source: 'client-outdated', appVersion: undefined }));

    expect(newFile.isConnected).toBe(true);
    expect(screen.queryByRole('heading', { name: 'Handbook' })).toBeNull();
  });
});

test('offers nothing until it is known whether the person can edit', async () => {
  openCloudBrain();
  renderWithI18n(<EmptyEditorState />);
  await act(async () => {});
  expect(offersToCreate()).toBe(false);
  expect(screen.queryByRole('heading')).toBeNull();

  act(() => void bindBrowserBrainPrincipal(brainPrincipalFor('viewer')));

  expect(await screen.findByRole('heading', { name: 'Handbook' })).toBeTruthy();
});
