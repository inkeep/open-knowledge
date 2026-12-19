import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import type { PropsWithChildren } from 'react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { commands, page } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { expectToastExpiresIn, shownNotices } from '@/components/ui/base-toast.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import {
  createEmptyEditorPane,
  createEmptyEditorWorkspace,
  type EditorPaneState,
  type EditorWorkspaceState,
  transitionEditorWorkspace,
} from '@/editor/editor-panes';
import { skillFileTabId } from '@/editor/editor-tabs';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { readManagedHashHistoryEntry } from '@/lib/doc-hash';
import { i18n } from '@/lib/i18n';
import { __resetBrainRuntimeForTests, setBrainRuntime } from '@/lib/runtime-profile';
import answers from '@/lib/skill-write-answers.json';
import { toast } from '@/lib/toast';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

function workspaceWith(
  pane: Pick<EditorPaneState, 'openTabs' | 'activeTabId' | 'previewTabId' | 'pinnedTabIds'>,
): EditorWorkspaceState {
  const { focusedPaneId } = createEmptyEditorWorkspace();
  return { panes: [{ ...createEmptyEditorPane(focusedPaneId), ...pane }], focusedPaneId };
}

const noTabs = { openTabs: [], activeTabId: null, previewTabId: null, pinnedTabIds: [] };
const openTarget = vi.fn();
const closeDocument = vi.fn();
let workspace = workspaceWith(noTabs);
const remapTabIds = (remap: (tabId: string) => string | null) => {
  workspace = transitionEditorWorkspace(workspace, { type: 'remap-tabs', remap }).workspace;
};
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    openTarget,
    closeDocument,
    remapTabIds,
    activePath: '.claude/skills/old-name/SKILL.md',
    openTabs: ['.claude/skills/old-name/SKILL.md'],
    documentViewOf: () => 'plain',
  }),
}));
const beginSkillWrite = vi.fn();
const endSkillWrite = vi.fn();
const beginSkillRelocation = vi.fn();
const endSkillRelocation = vi.fn();
const emitSkillsChanged = vi.fn();
vi.doMock('@/lib/documents-events', () => ({
  beginSkillWrite,
  endSkillWrite,
  beginSkillRelocation,
  endSkillRelocation,
  emitSkillsChanged,
}));
const moveSkill = vi.fn<typeof import('@/lib/skills-api').moveSkill>();
const completedRename = {
  ok: true,
  outcome: 'renamed',
  committed: false,
  warnings: [],
  to: '.claude/skills/new-name',
} satisfies Awaited<ReturnType<typeof moveSkill>>;
const renameSkillFile = vi.fn();
vi.doMock('@/lib/skills-api', () => ({ moveSkill, renameSkillFile }));
const whenSkillsListContains = vi.fn(() => Promise.resolve());
vi.doMock('@/hooks/use-skills', () => ({
  useSkills: () => ({ status: 'loading' }),
  whenSkillsListContains,
}));
vi.doMock('@/lib/toast', { spy: true });
let answersAsProblems = false;
vi.doMock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  return {
    ...actual,
    callBrainSkills: (
      operation: Parameters<typeof actual.callBrainSkills>[0],
      request: Parameters<typeof actual.callBrainSkills>[1] = {},
    ) =>
      answersAsProblems
        ? fetch(`brain:${operation}`, { method: 'POST', body: JSON.stringify(request.body) })
        : actual.callBrainSkills(operation, request),
  };
});

const { useRenameSkill } = await import('@/components/ManagedArtifactProperties');
const { SkillFileRenameDialog } = await import('@/components/SkillFileRenameDialog');

afterEach(cleanup);

function resetSpies() {
  workspace = workspaceWith(noTabs);
  beginSkillWrite.mockClear();
  endSkillWrite.mockClear();
  beginSkillRelocation.mockClear();
  endSkillRelocation.mockClear();
  emitSkillsChanged.mockClear();
  openTarget.mockReset();
  whenSkillsListContains.mockClear();
  moveSkill.mockReset();
  renameSkillFile.mockReset();
}

describe('useRenameSkill busy-mark bracketing', () => {
  const refusal = (status: number, problem: Record<string, string | boolean | string[]>) => () =>
    Promise.resolve(Response.json({ ...problem, title: 'storage diagnostic' }, { status }));
  const recorded = (reply: { status: number; body: object }) => () =>
    Promise.resolve(Response.json(reply.body, { status: reply.status }));
  const deviceRefused = (message: string) =>
    recorded({
      status: 400,
      body: {
        code: 'BAD_REQUEST',
        message,
        data: { reason: 'invalid_request', type: 'urn:openknowledge:error:invalid-request' },
      },
    });
  const deviceRenamed = (warnings: string[]) => ({
    status: 200,
    body: {
      from: '.agents/skills/old-name',
      to: '.agents/skills/new-name',
      committed: true,
      ...(warnings.length > 0 ? { warnings } : {}),
    },
  });
  const deviceRename = 'POST /v1/local/device/skills/old-name/rename';
  const cloudPage = '/projects/12345678-1234-4234-8234-123456789012#/docs/note';
  const unanswered = () => Promise.reject(new TypeError('Failed to fetch'));
  const notRenamed = "Couldn't rename old-name to new-name.";
  const laterStep = "old-name was renamed to new-name, but a later step didn't finish.";

  async function answerRenamesWith({
    answer,
    page,
    transport,
  }: {
    answer: () => Promise<Response>;
    page?: string;
    transport?: string;
  }) {
    const actual = await vi.importActual<typeof import('@/lib/skills-api')>('@/lib/skills-api');
    moveSkill.mockImplementation(actual.moveSkill);
    const send = vi.fn<typeof fetch>(answer);
    vi.stubGlobal('fetch', send);
    answersAsProblems = transport === undefined && page === undefined;
    const previousUrl = window.location.href;
    if (page !== undefined) window.history.replaceState(null, '', page);
    if (transport !== undefined) setBrainRuntime(true);
    const device = transport === 'machine' ? serveDeviceSkills() : undefined;
    device?.answerLocal('device.skills.rename', answer);
    if (transport === 'project') setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    onTestFinished(() => {
      answersAsProblems = false;
      setBrowserBrainId(null);
      __resetBrainRuntimeForTests();
      window.history.replaceState(null, '', previousUrl);
      vi.unstubAllGlobals();
      toast.clearAll();
    });
    const deviceRequests = () =>
      (device?.requests ?? []).map(({ method, url }) => `${method} ${url.pathname}`);
    return { send, deviceRequests };
  }

  test.each([
    {
      cause: 'a taken name',
      answer: refusal(409, { type: 'urn:openknowledge:error:document-already-exists' }),
      title: 'The name new-name is already taken, so choose another name for old-name.',
      description: '',
    },
    {
      cause: 'raw route folders kept',
      answer: recorded(answers.rawKept),
      title: 'Only some copies of old-name were renamed to new-name. The others kept the old name.',
      description: '',
    },
    {
      cause: 'public API folders kept',
      transport: 'project',
      page: cloudPage,
      answer: recorded(answers.publicKept),
      title: 'Only some copies of old-name were renamed to new-name. The others kept the old name.',
      description: '',
    },
    {
      cause: 'an unexplained refusal',
      answer: refusal(500, { type: 'urn:openknowledge:error:internal' }),
      title: notRenamed,
      description: 'Try again.',
    },
    {
      cause: 'an outdated app',
      answer: refusal(409, { type: 'urn:openknowledge:error:client-outdated' }),
      title: notRenamed,
      description: 'Reload the page to keep working with this brain.',
    },
    {
      cause: 'a reserved local name',
      toName: 'open-knowledge',
      answer: refusal(400, { type: 'urn:openknowledge:error:reserved-document-name' }),
      title: "Couldn't rename old-name to open-knowledge.",
      description: 'That name is reserved. Choose another.',
    },
    {
      cause: 'a Cloud reserved prefix',
      transport: 'project',
      page: cloudPage,
      toName: 'open-knowledge-notes',
      answer: recorded(answers.reserved),
      title: "Couldn't rename old-name to open-knowledge-notes.",
      description: 'That name is reserved. Choose another.',
    },
    {
      cause: 'a reserved global name',
      transport: 'machine',
      toName: 'open-knowledge-notes',
      answer: deviceRefused('Invalid skill name.'),
      title: "Couldn't rename old-name to open-knowledge-notes.",
      description: 'That name is reserved. Choose another.',
    },
    {
      cause: 'global frontmatter that does not parse',
      transport: 'machine',
      answer: deviceRefused(
        `${answers.machineFrontmatter.body.title} ${answers.machineFrontmatter.body.detail}`,
      ),
      title: notRenamed,
      description: '',
    },
    {
      cause: 'a missing skill',
      transport: 'project',
      page: cloudPage,
      answer: recorded(answers.gone),
      title: notRenamed,
      description: '',
    },
    {
      cause: 'denied permission',
      transport: 'project',
      page: cloudPage,
      answer: recorded(answers.forbidden),
      title: notRenamed,
      description: "You don't have permission to change skills here.",
    },
    {
      cause: 'an unsent project call',
      transport: 'unsent',
      page: cloudPage,
      answer: () => Promise.reject(new Error('Unexpected request')),
      title: notRenamed,
      description: "You're offline or can't reach the cloud. Reconnect and try again.",
    },
    { cause: 'no answer', answer: unanswered, title: notRenamed, description: 'Try again.' },
    {
      cause: 'no answer from the cloud',
      page: cloudPage,
      answer: unanswered,
      title: notRenamed,
      description: "You're offline or can't reach the cloud. Reconnect and try again.",
    },
  ])(
    'a rename refused for $cause explains why and releases both marks',
    async ({ answer, title, description, page, transport, toName = 'new-name' }) => {
      resetSpies();
      const { send, deviceRequests } = await answerRenamesWith({ answer, page, transport });
      const scope = transport === 'machine' ? 'global' : 'project';
      render(<BaseToaster />);
      const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

      const failure = await act(() => result.current({ scope, name: 'old-name' }, toName));
      if (transport === 'project')
        expect(send.mock.calls.map(([url]) => brainApiRoute(url))).toEqual([
          'skills/old-name/rename',
        ]);
      if (transport === 'machine')
        expect([send.mock.calls, deviceRequests()]).toEqual([[], [deviceRename]]);
      if (transport === 'unsent') expect(send).not.toHaveBeenCalled();
      expect(failure).toMatchObject({
        ok: false,
        error: description === '' ? title : `${title} ${description}`,
      });
      const card = await screen.findByRole('dialog', { name: title });
      expect(card).toHaveAccessibleDescription(description);
      expect(Array.from(card.querySelectorAll('bdi'), (node) => node.textContent).sort()).toEqual(
        [toName, 'old-name'].sort(),
      );

      expect(beginSkillRelocation.mock.calls).toEqual([[scope, 'old-name']]);
      expect(beginSkillWrite.mock.calls).toEqual([[scope, toName]]);
      expect(endSkillRelocation.mock.calls).toEqual([[scope, 'old-name']]);
      expect(endSkillWrite.mock.calls).toEqual([[scope, toName]]);
      expect(openTarget).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      cause: 'a later step after all folders moved',
      transport: 'project',
      page: cloudPage,
      answer: recorded(answers.placement),
      opened: '.agents/skills/new-name/SKILL.md',
      title: laterStep,
    },
    {
      cause: 'a later step on the raw route',
      answer: recorded(answers.rawPlacement),
      opened: '.agents/skills/new-name/SKILL.md',
      title: laterStep,
    },
  ])(
    'a rename committed before $cause follows the new name and warns what did not finish',
    async ({ answer, page: url, transport, opened, title }) => {
      resetSpies();
      const scope = 'project';
      const fileTab = (name: string) =>
        skillFileTabId({ scope, name, path: 'references/guide.md' });
      workspace = workspaceWith({
        openTabs: [fileTab('old-name')],
        activeTabId: fileTab('old-name'),
        previewTabId: null,
        pinnedTabIds: [],
      });
      const { send } = await answerRenamesWith({ answer, page: url, transport });
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      render(<BaseToaster />);
      const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

      const renamed = await act(() => result.current({ scope, name: 'old-name' }, 'new-name'));

      expect(send).toHaveBeenCalledTimes(1);
      expect(renamed).toMatchObject({ ok: true });
      const card = await page.getByRole('dialog', { name: title, exact: true }).findElement();
      expect(shownNotices()).toEqual([{ title, type: 'warning', description: null }]);
      expect(Array.from(card.querySelectorAll('bdi'), (node) => node.textContent)).toEqual([
        'old-name',
        'new-name',
      ]);
      expect(emitSkillsChanged).toHaveBeenCalled();
      expect(workspace.panes[0]?.openTabs).toEqual([fileTab('new-name')]);
      if (opened !== undefined)
        expect(openTarget).toHaveBeenCalledWith(
          expect.objectContaining({ documentPath: opened }),
          expect.anything(),
        );
      expect(whenSkillsListContains).toHaveBeenCalledWith(
        scope,
        'new-name',
        undefined,
        expect.any(AbortSignal),
      );
      await vi.waitFor(() => {
        expect(endSkillRelocation.mock.calls).toEqual([[scope, 'old-name']]);
        expect(endSkillWrite.mock.calls).toEqual([[scope, 'new-name']]);
      });
    },
  );

  test.each([
    {
      cause: 'project link and import warnings',
      transport: 'project',
      reply: answers.projectWarnings,
    },
    {
      cause: 'editor copy warnings',
      transport: 'machine',
      reply: deviceRenamed(answers.machineWarnings.body.warnings),
    },
    { cause: 'no warnings', transport: 'machine', reply: deviceRenamed([]) },
  ])('the notice for $cause reports the rename outcome', async ({ reply, transport }) => {
    resetSpies();
    const scope = transport === 'machine' ? 'global' : 'project';
    const warnings =
      reply.body.warnings !== undefined
        ? reply.body.warnings.map((warning) =>
            typeof warning === 'string' ? warning : warning.detail,
          )
        : [];
    const { send, deviceRequests } = await answerRenamesWith({
      answer: recorded(
        transport === 'project'
          ? reply
          : {
              status: 200,
              body: {
                ...deviceSkill('new-name'),
                ...(warnings.length > 0
                  ? { warnings: warnings.map((detail) => ({ code: 'incomplete', detail })) }
                  : {}),
              },
            },
      ),
      ...(transport === 'project' ? { page: cloudPage } : {}),
      transport,
    });
    await commands.parkPointerOutsideViewport();
    window.focus();
    expect(document.hasFocus()).toBe(true);
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    render(<BaseToaster />);
    const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

    const renamed = await act(() => result.current({ scope, name: 'old-name' }, 'new-name'));

    expect([send.mock.calls.map(([url]) => brainApiRoute(url)), deviceRequests()]).toEqual(
      transport === 'project' ? [['skills/old-name/rename'], []] : [[], [deviceRename]],
    );
    expect(renamed).toMatchObject({
      ok: true,
      outcome: 'renamed',
      committed: 'committed' in reply.body ? reply.body.committed : true,
    });
    const title = 'Renamed to new-name';
    const card = page.getByRole('dialog', { name: title });
    const description = warnings.length > 0 ? warnings.join(' ') : null;
    await expect.element(card).toBeVisible();
    expect(shownNotices()).toEqual([
      { title, type: description ? 'warning' : 'success', description },
    ]);
    if (description) await expectToastExpiresIn(card, 30_000);
  });

  test('a rejected rename releases both marks and rethrows', async () => {
    resetSpies();
    moveSkill.mockRejectedValue(new Error('network down'));
    const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

    await expect(
      result.current({ scope: 'project', name: 'old-name' }, 'new-name'),
    ).rejects.toThrow('network down');
    expect(endSkillRelocation.mock.calls).toEqual([['project', 'old-name']]);
    expect(endSkillWrite.mock.calls).toEqual([['project', 'new-name']]);
  });

  test('a retarget throw after a successful rename still releases both marks', async () => {
    resetSpies();
    moveSkill.mockResolvedValue(completedRename);
    openTarget.mockImplementation(() => {
      throw new Error('retarget boom');
    });
    const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

    const out = await result.current({ scope: 'project', name: 'old-name' }, 'new-name');
    expect(out.ok).toBe(true);
    await waitFor(() => {
      expect(endSkillRelocation.mock.calls).toEqual([['project', 'old-name']]);
      expect(endSkillWrite.mock.calls).toEqual([['project', 'new-name']]);
    });
    expect(whenSkillsListContains).toHaveBeenCalledWith(
      'project',
      'new-name',
      undefined,
      expect.any(AbortSignal),
    );
  });

  test('retargeting the active skill keeps the replacement navigation preview', async () => {
    openTarget.mockReset();
    window.history.replaceState(null, '', '/app#/.claude/skills/old-name/SKILL.md');
    const listed = storedDocumentPath('.claude/skills/old-name/SKILL.md');
    setPageListCache({
      pages: new Set([listed]),
      folderPaths: new Set(),
      pagesBySlug: new Map(),
      documentIndex: documentIndexOf(new Set([listed]), true),
    });
    onTestFinished(__resetPageListCacheForTests);
    moveSkill.mockResolvedValue(completedRename);
    const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

    await result.current({ scope: 'project', name: 'old-name' }, 'new-name');

    expect(openTarget).toHaveBeenCalledWith(
      {
        kind: 'doc',
        target: '.claude/skills/new-name/SKILL.md',
        documentPath: '.claude/skills/new-name/SKILL.md',
      },
      { tabBehavior: 'replace-active', disposition: 'preview' },
    );
    expect(window.location.hash).toBe('#/.claude/skills/new-name/SKILL.md');
    expect(readManagedHashHistoryEntry(window.history.state)).toEqual(
      expect.objectContaining({ disposition: 'preview' }),
    );
  });
});

describe('skill file tabs after a rename', () => {
  test('a renamed global skill moves its file tabs in place and keeps the active tab, pins and preview', async () => {
    resetSpies();
    const pinned = skillFileTabId({
      scope: 'global',
      name: 'old-name',
      path: 'references/guide.md',
      host: 'cursor',
    });
    const active = skillFileTabId({ scope: 'global', name: 'old-name', path: 'SKILL.md' });
    const preview = skillFileTabId({ scope: 'global', name: 'other', path: 'SKILL.md' });
    workspace = workspaceWith({
      openTabs: [pinned, active, preview],
      activeTabId: active,
      previewTabId: preview,
      pinnedTabIds: [pinned],
    });
    moveSkill.mockResolvedValue(completedRename);
    const { result } = renderHook(() => useRenameSkill(), { wrapper: Locale });

    await result.current({ scope: 'global', name: 'old-name' }, 'new-name');

    const renamedPinned = skillFileTabId({
      scope: 'global',
      name: 'new-name',
      path: 'references/guide.md',
      host: 'cursor',
    });
    const renamedActive = skillFileTabId({ scope: 'global', name: 'new-name', path: 'SKILL.md' });
    expect(workspace.panes).toMatchObject([
      {
        openTabs: [renamedPinned, renamedActive, preview],
        activeTabId: renamedActive,
        previewTabId: preview,
        pinnedTabIds: [renamedPinned],
      },
    ]);
  });

  test('renaming a skill file from its dialog moves only the tab open on that file', async () => {
    resetSpies();
    const renamed = skillFileTabId({ scope: 'global', name: 'pdf', path: 'references/a.md' });
    const sibling = skillFileTabId({ scope: 'global', name: 'pdf', path: 'references/c.md' });
    workspace = workspaceWith({
      openTabs: [renamed, sibling],
      activeTabId: renamed,
      previewTabId: null,
      pinnedTabIds: [],
    });
    renameSkillFile.mockResolvedValue({ ok: true, from: 'references/a.md', to: 'references/b.md' });
    render(
      <SkillFileRenameDialog
        target={{
          skill: { scope: 'global', name: 'pdf' } as SkillsListEntry,
          filePath: 'references/a.md',
        }}
        onOpenChange={() => {}}
      />,
    );

    fireEvent.change(screen.getByLabelText('Path'), { target: { value: 'references/b.md' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));

    const moved = skillFileTabId({ scope: 'global', name: 'pdf', path: 'references/b.md' });
    await waitFor(() => {
      expect(workspace.panes).toMatchObject([{ openTabs: [moved, sibling], activeTabId: moved }]);
    });
  });
});

function Locale({ children }: PropsWithChildren) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}
