import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-collab-url')>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: 'ws://localhost:1/collab',
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { installSettingsApi } = await import('@/lib/data/settings-api.test-helper');
const { setBrowserBrainId } = await import('@/lib/brain-capabilities');
const { localBrainScope, TEST_LOCAL_BRAIN_ID } = await import('./stored-names.test-helper');
const { docTabId, editorTabSessionItem, skillFileTabId, skillPreviewTabId, writeEditorTabSession } =
  await import('./editor-tabs');

const NOTES_TAB = docTabId('notes/a');
const SKILL_FILE_TAB = skillFileTabId({ scope: 'project', name: 'triage', path: 'scripts/run.sh' });
const SKILL_PREVIEW_TAB = skillPreviewTabId({
  flavor: 'explore',
  source: 'acme/skills',
  name: 'release-notes',
  subtitle: 'acme/skills',
  level: 'project',
});

function Harness() {
  const ctx = useDocumentContext();
  return (
    <>
      <output data-testid="open-tabs">{ctx.openTabs.join('|')}</output>
      <output data-testid="active-tab">{ctx.activeTabId ?? ''}</output>
    </>
  );
}

function seedSession() {
  setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
  writeEditorTabSession(editorTabSessionItem(localBrainScope()), {
    updatedAt: null,
    panes: [
      {
        id: 'pane-main',
        openTabs: [SKILL_PREVIEW_TAB, NOTES_TAB, SKILL_FILE_TAB],
        pinnedTabIds: [SKILL_PREVIEW_TAB],
        activeTabId: SKILL_PREVIEW_TAB,
        size: 100,
      },
    ],
    focusedPaneId: 'pane-main',
  });
}

async function renderProvider() {
  render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await act(async () => {});
}

let settingsApi: SettingsApiFake | undefined;

beforeEach(() => {
  settingsApi = installSettingsApi();
});

afterEach(() => {
  cleanup();
  settingsApi?.uninstall();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.location.hash = '';
});

describe('restoring a tab session', () => {
  test('restores skill preview and skill file tabs', async () => {
    seedSession();

    await renderProvider();

    expect(screen.getByTestId('open-tabs').textContent).toBe(
      [SKILL_PREVIEW_TAB, NOTES_TAB, SKILL_FILE_TAB].join('|'),
    );
    expect(screen.getByTestId('active-tab').textContent).toBe(SKILL_PREVIEW_TAB);
  });
});
