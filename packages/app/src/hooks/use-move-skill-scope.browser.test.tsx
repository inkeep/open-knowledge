import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { SkillsListEntry } from '@inkeep/openknowledge-core/schemas/api';
import { cleanup, waitFor } from '@testing-library/react';
import { act, createRef, type Ref, useImperativeHandle } from 'react';
import { afterEach, assert, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import {
  hasCommentDraftFlushers,
  registerCommentDraftFlush,
} from '@/comments/comment-draft-lifecycle';
import { docNavigationTarget, skillFileNavigationTarget } from '@/components/navigation-targets';
import { createClientRemovalReconciler } from '@/editor/client-removal-reconciliation';
import { DocumentProvider, useDocumentContext } from '@/editor/DocumentContext';
import { docTabId, skillFileTabId } from '@/editor/editor-tabs';
import { enterBrain, getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { type DeviceSkill, deviceSkill, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import {
  emitSkillsChanged,
  isOptimisticallyMoving,
  isSkillRelocating,
  isSkillWritePending,
} from '@/lib/documents-events';
import { fakeCollabSockets } from '@/lib/fake-collab-socket.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { setServerSkillMoves } from '@/lib/server-skill-moves';
import { fetchBrainFixture } from '@/test-utils/brain-api-fetch.test-helper';
import { serveLocalBrainBootstrap } from '@/test-utils/brain-server-reads.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { useMoveSkillScope } from './use-move-skill-scope';
import { useReconcileSkillTabs } from './use-reconcile-skill-tabs';
import { isSkillsListCurrent, useSkills } from './use-skills';

vi.mock('./use-skills', { spy: true });

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-api-fetch')>();
  return {
    ...actual,
    callBrainSkills: (
      operation: Parameters<typeof actual.callBrainSkills>[0],
      request: Parameters<typeof actual.callBrainSkills>[1] = {},
    ) =>
      operation === 'list'
        ? fetchBrainFixture('/brain/list', { signal: request.signal, scope: request.scope })
        : actual.callBrainSkills(operation, request),
  };
});

vi.mock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: 'ws://127.0.0.1:1/collab',
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

vi.mock('@/lib/server-info-refresh', () => ({
  refreshServerInfo: async () => {},
  startServerInfoRefresh: () => () => {},
}));

vi.mock('@/editor/client-removal-reconciliation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/client-removal-reconciliation')>();
  return { ...actual, createClientRemovalReconciler: vi.fn(actual.createClientRemovalReconciler) };
});

interface SkillMoveView {
  documents: ReturnType<typeof useDocumentContext>;
  move: ReturnType<typeof useMoveSkillScope>;
  catalog: ReturnType<typeof useSkills>;
}

function MoveView({ ref }: { ref: Ref<SkillMoveView> }) {
  const documents = useDocumentContext();
  const move = useMoveSkillScope();
  const catalog = useSkills();
  useImperativeHandle(ref, () => ({ documents, move, catalog }));
  return null;
}

function EditorCatalogSubscriber() {
  useReconcileSkillTabs();
  return null;
}

beforeEach(() => {
  serveLocalBrainBootstrap();
});

afterEach(() => {
  cleanup();
  setServerSkillMoves(false);
  setBrainRuntime(false);
  vi.unstubAllGlobals();
  window.location.hash = '';
});

type DeviceScopeMove = Awaited<ReturnType<LocalEndpointClient['device']['skills']['moveScope']>>;

function serveMove(
  getList: () => SkillsListEntry[] | Promise<SkillsListEntry[]>,
  backend:
    | ((body: unknown) => Response)
    | {
        global: () => readonly DeviceSkill[] | Promise<readonly DeviceSkill[]>;
        moveScope?: (body: unknown) => DeviceScopeMove;
      },
) {
  const fetchOther = globalThis.fetch;
  const onDevice = typeof backend !== 'function';
  setBrainRuntime(onDevice);
  setServerSkillMoves(!onDevice);
  if (onDevice) {
    const { global, moveScope } = backend;
    const endpoint = serveDeviceSkills();
    endpoint.answerLocal('device.skills.list', async () => ({
      items: [...(await global())],
      etag: null,
      hostAliases: {},
      nextCursor: null,
    }));
    if (moveScope)
      endpoint.answerLocal('device.skills.moveScope', async (request) =>
        moveScope({
          name: decodeURIComponent(new URL(request.url).pathname.split('/').at(-2) ?? ''),
          ...(await request.json()),
        }),
      );
  }
  vi.stubGlobal('WebSocket', fakeCollabSockets().Socket);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input), location.href);
    if (url.pathname === '/brain/list')
      return Response.json({ skills: await getList(), truncated: false });
    if (!onDevice && url.pathname === '/v1/local/skills/move-scope')
      return backend(await new Request(input instanceof Request ? input : url, init).json());
    return fetchOther(input, init);
  });
  emitSkillsChanged();
}

function mountMoveWorkspace(subscribed: boolean) {
  const view = createRef<SkillMoveView>();
  const workspace = (reconcile: boolean) => (
    <DocumentProvider>
      <MoveView ref={view} />
      {reconcile ? <EditorCatalogSubscriber /> : null}
    </DocumentProvider>
  );
  const read = () => {
    assert.isNotNull(view.current);
    return view.current;
  };
  const { rerender } = renderWithI18n(workspace(subscribed));
  const deliverCatalog = () => act(async () => rerender(workspace(true)));
  return { read, deliverCatalog };
}

async function setupMoveToGlobal(
  name: string,
  {
    sourceListed = true,
    onMoveSubmitted,
  }: { sourceListed?: boolean; onMoveSubmitted?: () => void } = {},
) {
  const sourceDoc = `.agents/skills/${name}/SKILL.md`;
  const source: SkillsListEntry = {
    scope: 'project',
    name,
    path: sourceDoc,
    hosts: ['agents'],
    installed: true,
  };
  const globalSkill: SkillsListEntry = {
    scope: 'global',
    name,
    path: `.openknowledge/skills/${name}/SKILL.md`,
    hosts: [],
    installed: false,
  };
  const destinationTab = skillFileTabId({ scope: 'global', name, path: 'SKILL.md' });
  const submitted = Promise.withResolvers<unknown>();
  const outcome = Promise.withResolvers<boolean>();
  const initial = sourceListed ? [source] : [];
  let listed = initial;
  serveMove(
    () => listed,
    (body) => {
      submitted.resolve(body);
      listed = [globalSkill];
      onMoveSubmitted?.();
      return Response.json({ path: null, droppedLocations: [], warnings: [] });
    },
  );
  const { read, deliverCatalog } = mountMoveWorkspace(false);
  await waitFor(() => {
    expect(read().documents.tabSessionLoaded).toBe(true);
    expect(read().catalog).toMatchObject({ status: 'ready', data: initial });
  });
  act(() => read().documents.closeTabs(read().documents.openTabs, { force: true }));
  const openDoc = (documentPath: string, disposition: 'permanent' | 'preview') =>
    act(() =>
      read().documents.openTarget(docNavigationTarget(documentPath, 'plain'), { disposition }),
    );
  const finishMove = async (...removedDocs: string[]) => {
    await act(async () => {
      void read().move({ scope: 'project', name }, 'global').then(outcome.resolve, outcome.reject);
      expect(await submitted.promise).toEqual({ name, fromScope: 'brain', toScope: 'global' });
    });
    await act(async () => read().catalog.refresh());
    await waitFor(() =>
      expect(read().catalog).toMatchObject({ status: 'ready', data: [globalSkill] }),
    );
    await act(async () => {
      emitSkillsChanged();
      expect(await outcome.promise).toBe(true);
    });
    expect(isSkillRelocating('project', name)).toBe(false);

    const removal = vi.mocked(createClientRemovalReconciler).mock.results.at(-1);
    assert(removal?.type === 'return');
    for (const documentPath of removedDocs)
      await act(() => removal.value.reconcileAuthRemoval({ documentPath }));
    await deliverCatalog();
  };
  return { read, openDoc, finishMove, sourceDoc, destinationTab };
}

test('a skill moved from Brain to Global keeps its active tab after late source removal', async () => {
  const { read, openDoc, finishMove, sourceDoc, destinationTab } =
    await setupMoveToGlobal('late-removal');
  openDoc(sourceDoc, 'preview');
  expect(read().documents.openTabs).toEqual([docTabId(sourceDoc)]);
  expect(read().documents.activeTabId).toBe(docTabId(sourceDoc));
  await finishMove(sourceDoc);
  expect(read().documents.openTabs).toEqual([destinationTab]);
  expect(read().documents.activeTabId).toBe(destinationTab);
});

test('a confirmed move keeps the active skill when its root and companion are open', async () => {
  const { read, openDoc, finishMove, sourceDoc, destinationTab } =
    await setupMoveToGlobal('active-companion');
  const unrelated = 'notes/another-page';
  const companion = '.agents/skills/active-companion/references/guide.md';
  openDoc(unrelated, 'permanent');
  openDoc(sourceDoc, 'permanent');
  openDoc(companion, 'permanent');
  expect(read().documents.openTabs).toEqual([unrelated, sourceDoc, companion].map(docTabId));
  expect(read().documents.activeTabId).toBe(docTabId(companion));
  await finishMove(sourceDoc, companion);
  expect(read().documents.openTabs).toEqual([docTabId(unrelated), destinationTab]);
  expect(read().documents.activeTabId).toBe(destinationTab);
});

test('moving a background skill keeps its root tab and leaves the unrelated tab active', async () => {
  const { read, openDoc, finishMove, sourceDoc, destinationTab } =
    await setupMoveToGlobal('background-skill');
  const companion = '.agents/skills/background-skill/references/guide.md';
  const unrelated = 'notes/in-focus';
  openDoc(companion, 'permanent');
  openDoc(unrelated, 'permanent');
  openDoc(sourceDoc, 'permanent');
  openDoc(unrelated, 'permanent');
  expect(read().documents.openTabs).toEqual([companion, unrelated, sourceDoc].map(docTabId));
  expect(read().documents.activeTabId).toBe(docTabId(unrelated));
  await finishMove(sourceDoc, companion);
  expect(read().documents.openTabs).toEqual([docTabId(unrelated), destinationTab]);
  expect(read().documents.activeTabId).toBe(docTabId(unrelated));
});

test('a confirmed move follows an open Brain root absent from the source catalog', async () => {
  const { read, openDoc, finishMove, sourceDoc, destinationTab } = await setupMoveToGlobal(
    'unlisted-root',
    { sourceListed: false },
  );
  openDoc(sourceDoc, 'permanent');
  expect(read().documents.activeTabId).toBe(docTabId(sourceDoc));
  await finishMove(sourceDoc);
  expect(read().documents.openTabs).toEqual([destinationTab]);
  expect(read().documents.activeTabId).toBe(destinationTab);
});

test('opening the next preview replaces a skill followed by a scope move', async () => {
  const { read, openDoc, finishMove, sourceDoc, destinationTab } =
    await setupMoveToGlobal('scope-preview');
  openDoc(sourceDoc, 'preview');
  await finishMove(sourceDoc);
  expect(read().documents.activeTabId).toBe(destinationTab);
  const next = 'notes/next-preview';
  openDoc(next, 'preview');
  expect(read().documents.openTabs).toEqual([docTabId(next)]);
});

test('a move activates an already-open destination and preserves its permanent tab', async () => {
  const name = 'open-destination';
  const { promise: heldDraftFlush, resolve: releaseDraftFlush } = Promise.withResolvers<void>();
  let unregisterDraftFlush = () => {};
  onTestFinished(() => unregisterDraftFlush());
  const { read, openDoc, finishMove, sourceDoc, destinationTab } = await setupMoveToGlobal(name, {
    onMoveSubmitted: () => {
      unregisterDraftFlush = registerCommentDraftFlush(() => heldDraftFlush);
    },
  });
  const unrelated = 'notes/another-page';
  const next = 'notes/next-preview';
  openDoc(unrelated, 'permanent');
  act(() =>
    read().documents.openTarget(
      skillFileNavigationTarget({ scope: 'global', name, path: 'SKILL.md' }),
      { disposition: 'permanent' },
    ),
  );
  openDoc(sourceDoc, 'preview');
  expect(read().documents.openTabs).toContain(destinationTab);
  expect(read().documents.activeTabId).toBe(docTabId(sourceDoc));
  await finishMove(sourceDoc);
  expect(hasCommentDraftFlushers()).toBe(true);
  expect(read().documents.openTabs).toEqual([docTabId(unrelated), destinationTab]);
  expect.soft(read().documents.activeTabId).toBe(destinationTab);

  unregisterDraftFlush();
  openDoc(next, 'preview');
  expect(read().documents.openTabs).toEqual([docTabId(unrelated), destinationTab, docTabId(next)]);
  expect(read().documents.activeTabId).toBe(docTabId(next));
  await act(async () => releaseDraftFlush());
  expect(read().documents.activeTabId).toBe(docTabId(next));
});

test('a confirmed Global move follows its only open companion to the Brain skill', () =>
  verifyMoveToBrain('return-companion', 'references/guide.md', false));

test('a confirmed Global move keeps the Brain skill active through a stale catalog', () =>
  verifyMoveToBrain('return-root', 'SKILL.md', true));

async function verifyMoveToBrain(name: string, path: string, holdCatalog: boolean) {
  const directory = `.agents/skills/${name}`;
  const source: SkillsListEntry = {
    scope: 'global',
    name,
    path: `${directory}/SKILL.md`,
    filePaths: ['SKILL.md', 'references/guide.md'],
    hosts: ['agents'],
    installed: true,
  };
  const destination: SkillsListEntry = { ...source, scope: 'project' };
  const other: SkillsListEntry = {
    ...destination,
    name: 'other-brain-skill',
    path: '.agents/skills/other-brain-skill/SKILL.md',
  };
  const catalog = (entry: SkillsListEntry) => (holdCatalog ? [other, entry] : [entry]);
  const freshList = Promise.withResolvers<void>();
  onTestFinished(() => freshList.resolve());
  let confirmed = false;
  let moveBody: unknown;
  serveMove(
    async () => {
      if (confirmed && holdCatalog) await freshList.promise;
      return catalog(confirmed ? destination : source);
    },
    (body) => {
      moveBody = body;
      confirmed = true;
      return Response.json({ path: directory, droppedLocations: [], warnings: [] });
    },
  );
  const { read } = mountMoveWorkspace(true);
  await waitFor(() => {
    expect(read().documents.tabSessionLoaded).toBe(true);
    expect(read().catalog).toMatchObject({ status: 'ready', data: catalog(source) });
  });
  const sourceFile = skillFileNavigationTarget({ scope: 'global', name, path });
  const otherDoc = '.agents/skills/other-brain-skill/SKILL.md';
  act(() => {
    read().documents.closeTabs(read().documents.openTabs, { force: true });
    if (holdCatalog)
      read().documents.openTarget(docNavigationTarget(otherDoc, 'plain'), {
        disposition: 'permanent',
      });
    read().documents.openTarget(sourceFile, { disposition: 'permanent' });
  });
  const otherTabs = holdCatalog ? [docTabId(otherDoc)] : [];
  expect(read().documents.openTabs).toEqual([...otherTabs, skillFileTabId(sourceFile)]);
  expect(read().documents.activeTabId).toBe(skillFileTabId(sourceFile));
  const skillsHook = vi.mocked(useSkills);
  skillsHook.mockClear();
  await act(async () => {
    expect(await read().move({ scope: 'global', name }, 'project')).toBe(true);
  });
  expect(moveBody).toEqual({ name, fromScope: 'global', toScope: 'brain' });
  const destinationTab = docTabId(`${directory}/SKILL.md`);
  if (holdCatalog) {
    expect(
      skillsHook.mock.calls.some(([options], index) => {
        if (!options?.enabled) return false;
        const result = skillsHook.mock.results[index];
        if (result?.type !== 'return') return false;
        const state = result.value;
        return (
          state.status === 'ready' &&
          !isSkillsListCurrent(state.generation) &&
          state.data.some((skill) => skill.name === name && skill.scope === 'global')
        );
      }),
    ).toBe(true);
    expect(read().documents.activeTabId).toBe(destinationTab);
  }
  await act(async () => {
    freshList.resolve();
    read().catalog.refresh();
  });
  await waitFor(() =>
    expect(read().catalog).toMatchObject({ status: 'ready', data: catalog(destination) }),
  );
  expect(read().documents.activeTabId).toBe(destinationTab);
  expect(read().documents.openTabs).toEqual([...otherTabs, destinationTab]);
}

test('a Global copy moved to the brain in one call leaves its same-name sibling active', async () => {
  const name = 'shared-global';
  const directory = `.agents/skills/${name}`;
  const source: SkillsListEntry = {
    scope: 'global',
    name,
    path: `${directory}/SKILL.md`,
    hosts: ['agents', 'claude'],
    conflictHosts: ['cursor'],
    installed: true,
  };
  const sibling: SkillsListEntry = {
    scope: 'global',
    name,
    path: `.cursor/skills/${name}/SKILL.md`,
    hosts: ['cursor'],
    installed: true,
  };
  const destination: SkillsListEntry = {
    scope: 'project',
    name,
    path: source.path,
    hosts: ['agents'],
    installed: true,
    hubOffered: true,
  };
  const initial = [source, { ...sibling, conflictHosts: source.hosts }];
  const brainId =
    parseDeviceBrainId('5c2e8a41-7d3b-4f6a-9e1c-2b8d4f6a0c3e') ?? expect.unreachable();
  const previous = getBrainScope();
  onTestFinished(() => switchBrainScope(previous));
  enterBrain({ brain: { host: 'device', brainId }, server: location.origin });
  const moves: unknown[] = [];
  serveMove(() => (moves.length > 0 ? [destination] : []), {
    global: () =>
      moves.length > 0
        ? [deviceSkill(name, { path: sibling.path, hosts: sibling.hosts })]
        : [
            deviceSkill(name, {
              path: source.path,
              hosts: source.hosts,
              forks: [{ host: 'cursor', path: sibling.path, description: null }],
            }),
          ],
    moveScope: (body) => {
      moves.push(body);
      return deviceSkill(name, { path: destination.path });
    },
  });
  const { read } = mountMoveWorkspace(true);
  await waitFor(() => {
    expect(read().documents.tabSessionLoaded).toBe(true);
    expect(read().catalog).toMatchObject({ status: 'ready', data: initial });
  });
  const root = { scope: 'global' as const, name, path: 'SKILL.md' };
  const siblingTarget = skillFileNavigationTarget({ ...root, host: 'cursor' });
  const siblingTab = skillFileTabId(siblingTarget);
  const targets = [
    skillFileNavigationTarget(root),
    skillFileNavigationTarget({ ...root, host: 'agents' }),
    skillFileNavigationTarget({ ...root, host: 'claude' }),
    siblingTarget,
  ];
  act(() => {
    read().documents.closeTabs(read().documents.openTabs, { force: true });
    for (const target of targets) read().documents.openTarget(target, { disposition: 'permanent' });
  });
  expect(read().documents.openTabs).toEqual(targets.map(skillFileTabId));
  expect(read().documents.activeTabId).toBe(siblingTab);

  await act(async () => {
    expect(await read().move({ scope: 'global', name }, 'project')).toBe(true);
    read().catalog.refresh();
  });
  expect(moves).toEqual([{ name, brainId, fromScope: 'global', toScope: 'brain' }]);
  await waitFor(() =>
    expect(read().catalog).toMatchObject({ status: 'ready', data: [destination, sibling] }),
  );
  const { openTabs, activeTabId } = read().documents;
  expect({ openTabs, activeTabId }).toEqual({
    openTabs: [docTabId(`${directory}/SKILL.md`), siblingTab],
    activeTabId: siblingTab,
  });
});

test('a brain switch releases an unfinished skill move without following its late response', async () => {
  const name = 'switch-during-move';
  const sourceDoc = `.agents/skills/${name}/SKILL.md`;
  const source: SkillsListEntry = {
    scope: 'project',
    name,
    path: sourceDoc,
    hosts: ['agents'],
    installed: true,
  };
  const bodyRead = Promise.withResolvers<void>();
  const allowResponse = Promise.withResolvers<void>();
  const previous = getBrainScope();
  onTestFinished(() => {
    allowResponse.resolve();
    switchBrainScope(previous);
  });
  serveMove(
    () => [source],
    () => {
      const response = Response.json({ path: null, droppedLocations: [], warnings: [] });
      const readBody = response.text.bind(response);
      vi.spyOn(response, 'text').mockImplementation(async () => {
        bodyRead.resolve();
        await allowResponse.promise;
        return readBody();
      });
      return response;
    },
  );
  const { read } = mountMoveWorkspace(false);
  await waitFor(() => {
    expect(read().documents.tabSessionLoaded).toBe(true);
    expect(read().catalog).toMatchObject({ status: 'ready', data: [source] });
  });
  act(() => read().documents.openTarget(docNavigationTarget(sourceDoc, 'plain')));
  const outcome = Promise.withResolvers<boolean>();
  await act(async () => {
    void read().move({ scope: 'project', name }, 'global').then(outcome.resolve, outcome.reject);
    await bodyRead.promise;
  });
  expect(isSkillRelocating('project', name)).toBe(true);
  expect(isOptimisticallyMoving('project', name)).toBe(true);
  act(() => switchBrainScope({ brainPath: '/ws/another-move-project' }));
  expect(isOptimisticallyMoving('project', name)).toBe(false);
  expect(isSkillWritePending('project', name)).toBe(false);
  expect(isSkillRelocating('project', name)).toBe(false);
  expect(read().documents.hasCommittedTab(docTabId(sourceDoc))).toBe(true);
  await act(async () => {
    allowResponse.resolve();
    expect(await outcome.promise).toBe(false);
  });
  expect(read().documents.openTabs).not.toContain(
    skillFileTabId({ scope: 'global', name, path: 'SKILL.md' }),
  );
});

test('a Brain skill tab waits for Global to answer, then follows its skill to Global instead of closing', async () => {
  const name = 'moved-before-load';
  const brainDoc = `.agents/skills/${name}/SKILL.md`;
  const globalAnswer = Promise.withResolvers<void>();
  onTestFinished(() => globalAnswer.resolve());
  let brainReads = 0;
  serveMove(
    () => {
      brainReads += 1;
      return [];
    },
    {
      global: async () => {
        await globalAnswer.promise;
        return [deviceSkill(name)];
      },
    },
  );
  const { read } = mountMoveWorkspace(true);
  await waitFor(() => {
    expect(read().documents.tabSessionLoaded).toBe(true);
    expect(read().catalog).toMatchObject({ status: 'ready', data: [], machinePending: true });
  });
  act(() => read().documents.closeTabs(read().documents.openTabs, { force: true }));
  const readsBeforeTab = brainReads;
  act(() =>
    read().documents.openTarget(docNavigationTarget(brainDoc, 'plain'), {
      disposition: 'permanent',
    }),
  );
  await waitFor(() => expect(brainReads).toBeGreaterThan(readsBeforeTab));
  await act(async () => {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(read().catalog.machinePending).toBe(true);
  expect(read().documents.openTabs).toEqual([docTabId(brainDoc)]);

  await act(async () => globalAnswer.resolve());
  await waitFor(() => expect(read().catalog.machinePending).toBe(false));
  await waitFor(() =>
    expect(read().documents.openTabs).toEqual([
      skillFileTabId({ scope: 'global', name, path: 'SKILL.md' }),
    ]),
  );
});
