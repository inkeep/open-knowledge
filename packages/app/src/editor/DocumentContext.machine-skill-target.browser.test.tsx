import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { skillEntryFileLivePath } from '@/lib/managed-artifact-doc-name';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { localBrainScope, TEST_LOCAL_BRAIN_ID } from './stored-names.test-helper';

vi.doMock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://localhost:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const { skillFileFromHash } = await import('@/lib/doc-hash');
const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { docTabId, editorTabSessionItem, skillFileTabId, writeEditorTabSession } = await import(
  './editor-tabs'
);

const GLOBAL_SKILL_DOC = '__skill__/global/demo@codex';
const GLOBAL_REFERENCE_DOC = skillEntryFileLivePath(
  { scope: 'global', name: 'demo', path: '', hostQualifier: 'codex' },
  'references/notes.mdx',
);
const GLOBAL_EXTENSIONLESS_DOC = '__skill__/global/demo@codex/references/notes';
const GLOBAL_SCRIPT_DOC = '__skill__/global/demo@codex/scripts/run.sh';
const NOTES_DOC = 'notes/a';
const SKILL_TAB = skillFileTabId({
  scope: 'global',
  name: 'demo',
  path: 'SKILL.md',
  host: 'codex',
});
const REFERENCE_TAB = skillFileTabId({
  scope: 'global',
  name: 'demo',
  path: 'references/notes.mdx',
  host: 'codex',
});

function Harness() {
  const ctx = useDocumentContext();
  return (
    <>
      <span data-testid="open-tabs">{ctx.openTabs.join('|')}</span>
      <span data-testid="active-tab">{ctx.activeTabId ?? ''}</span>
      {[
        GLOBAL_SKILL_DOC,
        GLOBAL_REFERENCE_DOC,
        GLOBAL_EXTENSIONLESS_DOC,
        GLOBAL_SCRIPT_DOC,
        NOTES_DOC,
      ].map((documentPath) => (
        <button
          key={documentPath}
          type="button"
          onClick={() => ctx.openTarget({ kind: 'doc', target: documentPath, documentPath })}
        >
          {documentPath}
        </button>
      ))}
      <button type="button" onClick={() => ctx.activateTab(SKILL_TAB)}>
        activate SKILL.md
      </button>
      <button type="button" onClick={() => ctx.pinTab(SKILL_TAB)}>
        pin SKILL.md
      </button>
    </>
  );
}

function withBrainRuntime() {
  setBrainRuntime(true);
  onTestFinished(() => setBrainRuntime(false));
}

async function renderProvider() {
  render(
    <DocumentProvider>
      <Harness />
    </DocumentProvider>,
  );
  await act(async () => {});
}

async function click(name: string) {
  await userEvent.setup().click(screen.getByRole('button', { name }));
  await act(async () => {});
}

function openTabs(): string {
  return screen.getByTestId('open-tabs').textContent ?? '';
}

function activeTab(): string {
  return screen.getByTestId('active-tab').textContent ?? '';
}

async function open(documentPath: string): Promise<string> {
  await renderProvider();
  await click(documentPath);
  return openTabs();
}

function saveTabSession(openTabs: string[], activeTabId: string) {
  setBrowserBrainId(TEST_LOCAL_BRAIN_ID);
  writeEditorTabSession(editorTabSessionItem(localBrainScope()), {
    updatedAt: null,
    panes: [{ id: 'pane-main', openTabs, pinnedTabIds: [], activeTabId, size: 100 }],
    focusedPaneId: 'pane-main',
  });
}

beforeEach(({ onTestFinished }) => {
  const settingsApi = installSettingsApi();
  onTestFinished(() => settingsApi.uninstall());
});

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.location.hash = '';
});

function serveEveryFile(): ReturnType<typeof serveDeviceSkills> {
  const endpoint = serveDeviceSkills();
  endpoint.answerLocal('device.skills.files.get', (request) => ({
    path: new URL(request.url).searchParams.get('path') ?? '',
    text: 'x',
    etag: '"sha256-x"',
  }));
  return endpoint;
}

function fileReads(endpoint: ReturnType<typeof serveDeviceSkills>): number {
  return endpoint.requests.filter(({ url }) => url.pathname.endsWith('/files')).length;
}

describe('opening a global skill document', () => {
  test('a store-backed host opens SKILL.md as a skill file served over HTTP', async () => {
    withBrainRuntime();
    const endpoint = serveEveryFile();

    expect(await open(GLOBAL_SKILL_DOC)).toBe(SKILL_TAB);
    expect(fileReads(endpoint)).toBe(0);
  });

  test('a reference named from its .mdx file opens that file, though a .md one sits beside it', async () => {
    withBrainRuntime();
    const endpoint = serveEveryFile();

    expect(await open(GLOBAL_REFERENCE_DOC)).toBe(REFERENCE_TAB);
    expect(fileReads(endpoint)).toBe(0);
  });

  test.each([
    {
      label: 'an extensionless reference opens the exact path it names',
      documentPath: GLOBAL_EXTENSIONLESS_DOC,
      path: 'references/notes',
    },
    {
      label: 'a reference that names a non-markdown file opens that exact file',
      documentPath: GLOBAL_SCRIPT_DOC,
      path: 'scripts/run.sh',
    },
  ])('$label', async ({ documentPath, path }) => {
    withBrainRuntime();
    const endpoint = serveEveryFile();

    expect(await open(documentPath)).toBe(
      skillFileTabId({ scope: 'global', name: 'demo', path, host: 'codex' }),
    );
    expect(fileReads(endpoint)).toBe(0);
  });

  test('the address written for an activated host-qualified skill file reads back with the host', async () => {
    withBrainRuntime();
    await renderProvider();
    await click(GLOBAL_SKILL_DOC);
    await click('activate SKILL.md');

    expect(skillFileFromHash(window.location.hash)).toEqual({
      scope: 'global',
      name: 'demo',
      path: 'SKILL.md',
      host: 'codex',
    });
  });
});

describe('restoring a saved tab session', () => {
  test.each([
    {
      label: 'a store-backed host reopens a global skill and its reference as their files',
      restored: [SKILL_TAB, REFERENCE_TAB, docTabId(NOTES_DOC)],
      active: SKILL_TAB,
    },
  ])('$label', async ({ restored, active }) => {
    withBrainRuntime();
    saveTabSession(
      [docTabId(GLOBAL_SKILL_DOC), docTabId(GLOBAL_REFERENCE_DOC), docTabId(NOTES_DOC)],
      docTabId(GLOBAL_SKILL_DOC),
    );

    await renderProvider();

    expect(openTabs()).toBe(restored.join('|'));
    expect(activeTab()).toBe(active);
  });

  test('the restored address of an active host-qualified skill file reads back with the host', async () => {
    withBrainRuntime();
    saveTabSession([SKILL_TAB, docTabId(NOTES_DOC)], SKILL_TAB);

    await renderProvider();

    expect(activeTab()).toBe(SKILL_TAB);
    expect(skillFileFromHash(window.location.hash)).toEqual({
      scope: 'global',
      name: 'demo',
      path: 'SKILL.md',
      host: 'codex',
    });
  });
});
