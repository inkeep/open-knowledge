import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { installSettingsApi } from '@/lib/data/settings-api.test-helper';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import type { SkillMarkdownPathResolution } from '@/lib/skills-api';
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

const resolveSkillMarkdownPath =
  vi.fn<typeof import('@/lib/skills-api')['resolveSkillMarkdownPath']>();
vi.doMock('@/lib/skills-api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skills-api')>()),
  resolveSkillMarkdownPath,
}));

const skillsApi = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
const { skillFileFromHash } = await import('@/lib/doc-hash');
const { DocumentProvider, useDocumentContext } = await import('./DocumentContext');
const { docTabId, editorTabSessionItem, skillFileTabId, writeEditorTabSession } = await import(
  './editor-tabs'
);

const GLOBAL_SKILL_DOC = '__skill__/global/demo@codex';
const GLOBAL_REFERENCE_DOC = '__skill__/global/demo@codex/references/notes';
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
      {[GLOBAL_SKILL_DOC, GLOBAL_REFERENCE_DOC, GLOBAL_SCRIPT_DOC, NOTES_DOC].map((docName) => (
        <button
          key={docName}
          type="button"
          onClick={() => ctx.openTarget({ kind: 'doc', target: docName, docName })}
        >
          {docName}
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

async function open(docName: string): Promise<string> {
  await renderProvider();
  await click(docName);
  return openTabs();
}

function holdProbe(): (resolution: SkillMarkdownPathResolution) => Promise<void> {
  const { promise, resolve: settle } = Promise.withResolvers<SkillMarkdownPathResolution>();
  resolveSkillMarkdownPath.mockReturnValue(promise);
  return async (resolution) => {
    await act(async () => {
      settle(resolution);
    });
    await act(async () => {});
  };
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
  resolveSkillMarkdownPath.mockReset();
  setBrowserBrainId(null);
  window.localStorage.clear();
  window.location.hash = '';
});

describe('opening a global skill document', () => {
  test('a store-backed host opens SKILL.md as a skill file served over HTTP', async () => {
    withBrainRuntime();

    expect(await open(GLOBAL_SKILL_DOC)).toBe(SKILL_TAB);
    expect(resolveSkillMarkdownPath).not.toHaveBeenCalled();
  });

  test('a store-backed host opens a reference at the extension the skill holds', async () => {
    withBrainRuntime();
    resolveSkillMarkdownPath.mockResolvedValue({
      kind: 'path',
      path: 'references/notes.mdx',
    });

    expect(await open(GLOBAL_REFERENCE_DOC)).toBe(REFERENCE_TAB);
    expect(resolveSkillMarkdownPath).toHaveBeenCalledWith({
      scope: 'global',
      name: 'demo',
      stem: 'references/notes',
      host: 'codex',
    });
  });

  test.each([
    {
      label: 'an extensionless reference opens as its .md file',
      docName: GLOBAL_REFERENCE_DOC,
      path: 'references/notes.md',
    },
    {
      label: 'a reference that names a non-markdown file opens that exact file',
      docName: GLOBAL_SCRIPT_DOC,
      path: 'scripts/run.sh',
    },
  ])('when the skill holds no markdown file for it, $label', async ({ docName, path }) => {
    withBrainRuntime();
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.files.get', () =>
      Response.json(
        {
          defined: true,
          code: 'NOT_FOUND',
          message: 'No such file.',
          data: { type: 'urn:openknowledge:error:not-found' },
        },
        { status: 404 },
      ),
    );
    resolveSkillMarkdownPath.mockImplementation(skillsApi.resolveSkillMarkdownPath);
    await renderProvider();

    await click(docName);

    await vi.waitFor(() =>
      expect(openTabs()).toBe(
        skillFileTabId({ scope: 'global', name: 'demo', path, host: 'codex' }),
      ),
    );
    expect(
      endpoint.requests.filter(({ url }) => url.pathname === '/v1/local/device/skills/demo/files'),
    ).toHaveLength(2);
  });

  test('a probe that failed reports the files as unreadable and opens nothing', async () => {
    withBrainRuntime();
    resolveSkillMarkdownPath.mockResolvedValue({ kind: 'unavailable' });
    const toast = await import('@/lib/toast');
    const error = vi.spyOn(toast.toast, 'show');

    expect(await open(GLOBAL_REFERENCE_DOC)).toBe('');

    expect(error).toHaveBeenCalledWith(expect.objectContaining({ tone: 'error' }));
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

describe('a global skill reference still being resolved', () => {
  test('a later open supersedes it', async () => {
    withBrainRuntime();
    await renderProvider();
    const settle = holdProbe();

    await click(GLOBAL_REFERENCE_DOC);
    await click(GLOBAL_SKILL_DOC);
    await settle({ kind: 'path', path: 'references/notes.mdx' });

    expect(resolveSkillMarkdownPath).toHaveBeenCalledTimes(1);
    expect(openTabs()).toBe(SKILL_TAB);
  });

  test('switching to an open tab supersedes it', async () => {
    withBrainRuntime();
    await renderProvider();
    await click(GLOBAL_SKILL_DOC);
    await click(NOTES_DOC);
    const settle = holdProbe();

    await click(GLOBAL_REFERENCE_DOC);
    await click('activate SKILL.md');
    await settle({ kind: 'path', path: 'references/notes.mdx' });

    expect(resolveSkillMarkdownPath).toHaveBeenCalledTimes(1);
    expect(openTabs()).toBe([SKILL_TAB, docTabId(NOTES_DOC)].join('|'));
    expect(activeTab()).toBe(SKILL_TAB);
  });

  test('a workspace change that leaves the address alone does not supersede it', async () => {
    withBrainRuntime();
    await renderProvider();
    await click(GLOBAL_SKILL_DOC);
    const settle = holdProbe();

    await click(GLOBAL_REFERENCE_DOC);
    await click('pin SKILL.md');
    await settle({ kind: 'path', path: 'references/notes.mdx' });

    expect(openTabs()).toBe([SKILL_TAB, REFERENCE_TAB].join('|'));
    expect(activeTab()).toBe(REFERENCE_TAB);
  });

  test('a reference resolved after the provider unmounted is dropped without an error', async () => {
    withBrainRuntime();
    const rejections: unknown[] = [];
    const recordRejection = (event: PromiseRejectionEvent) => {
      rejections.push(event.reason);
    };
    window.addEventListener('unhandledrejection', recordRejection);
    onTestFinished(() => {
      window.removeEventListener('unhandledrejection', recordRejection);
    });
    recordRejection(
      new PromiseRejectionEvent('unhandledrejection', {
        promise: Promise.resolve(),
        reason: new Error('a rejection the reader must observe'),
      }),
    );
    expect(rejections).toHaveLength(1);
    rejections.length = 0;

    await renderProvider();
    const settle = holdProbe();

    await click(GLOBAL_REFERENCE_DOC);
    const hashBeforeTeardown = window.location.hash;
    cleanup();
    await settle({ kind: 'path', path: 'references/notes.mdx' });
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => resolve());
    });

    expect(resolveSkillMarkdownPath).toHaveBeenCalledTimes(1);
    expect(window.location.hash).toBe(hashBeforeTeardown);
    expect(rejections).toHaveLength(0);
  });
});

describe('restoring a saved tab session', () => {
  test.each([
    {
      label: 'a store-backed host reopens a global skill as its file and drops a reference',
      restored: [SKILL_TAB, docTabId(NOTES_DOC)],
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
