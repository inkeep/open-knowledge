import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { I18nProvider } from '@lingui/react';
import { cleanup, renderHook } from '@testing-library/react';
import { act, type PropsWithChildren } from 'react';
import { expect, onTestFinished, test, vi } from 'vitest';
import { useRenameSkill } from '@/components/ManagedArtifactProperties';
import { skillFileTabId } from '@/editor/editor-tabs';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, getBrainScopeSignal, switchBrainScope } from '@/lib/brain-scope';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createWebClients, pageCloudServer } from '@/lib/data/clients/web-clients';
import { emitSkillsChanged, isSkillRelocating, isSkillWritePending } from '@/lib/documents-events';
import { i18n } from '@/lib/i18n';
import { routePublicApiRequests } from '@/lib/public-api-client';
import answers from '@/lib/skill-write-answers.json';
import { hasActiveNotices, toast } from '@/lib/toast';
import { framesPassed } from '../../tests/foundation/controlled-time.test-helper';
import { isSkillsListCurrent, useSkills } from './use-skills';

const editor = vi.hoisted(() => ({
  openTarget: vi.fn(),
  remapTabIds: vi.fn<(remap: (tabId: string) => string) => void>(),
}));

vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    activePath: '.agents/skills/old-name/SKILL.md',
    openTabs: ['.agents/skills/old-name/SKILL.md'],
    documentViewOf: () => 'plain',
    openTarget: editor.openTarget,
    remapTabIds: editor.remapTabIds,
  }),
}));

const FIRST_BRAIN = 'b1058f9d-ef68-4ce4-88f1-02eab6d09ae4';
const NEXT_BRAIN = '5d0c7a9e-3f42-4b1e-9a6d-2c8e1f7b4a30';
const SOURCE = 'old-name';
const DESTINATION = 'new-name';

function skill(name: string): PublicApiOutputs['brains']['skills']['list']['items'][number] {
  return {
    name,
    path: `.agents/skills/${name}/SKILL.md`,
    hosts: ['agents'],
    description: null,
    symlinkedHosts: [],
    forks: [],
    filePaths: [],
    size: null,
    unservableReason: null,
    managed: false,
    origin: null,
    modified: false,
    revertable: false,
    plugin: null,
  };
}

function Locale({ children }: PropsWithChildren) {
  return <I18nProvider i18n={i18n}>{children}</I18nProvider>;
}

const holds = () => ({
  source: isSkillWritePending('project', SOURCE),
  destination: isSkillWritePending('project', DESTINATION),
  relocating: isSkillRelocating('project', SOURCE),
});

const pending = { source: true, destination: true, relocating: true };
const released = { source: false, destination: false, relocating: false };

const listRead = (brainId: string) => ({
  method: 'GET',
  path: `/brains/${brainId}/v1/brains/${brainId}/skills`,
});
const copyRead = (brainId: string) => ({
  method: 'GET',
  path: `/brains/${brainId}/v1/brains/${brainId}/skills/${SOURCE}`,
});
const renameWrite = (brainId: string) => ({
  method: 'POST',
  path: `/brains/${brainId}/v1/brains/${brainId}/skills/${SOURCE}/rename`,
});

function listed(list: ReturnType<typeof useSkills>) {
  return list.status === 'ready' ? list.data.map(({ name }) => name) : list;
}

function untilAborted(signal: AbortSignal | null, held: Promise<Response>): Promise<Response> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal?.reason);
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener('abort', abort, { once: true });
    held.then(resolve, reject);
  });
}

function heldBodyReply(status: number, body: unknown) {
  const reading = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  const stream = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        reading.resolve();
        await delivered.promise;
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  onTestFinished(() => delivered.resolve());
  return {
    response: new Response(stream, { status, headers: { 'content-type': 'application/json' } }),
    reading: reading.promise,
    deliver: () => delivered.resolve(),
  };
}

interface HeldRequest {
  readonly started: (signal: AbortSignal | null) => void;
  readonly answer: (signal: AbortSignal | null) => Promise<Response>;
}

function renameFixture() {
  expect(holds()).toEqual(released);
  const originalUrl = window.location.href;
  const server = pageCloudServer();
  const requests: Array<{ method: string; path: string }> = [];
  const listNames = new Map<string, string[]>();
  const posts = new Map<string, HeldRequest>();
  const copyReads = new Map<string, HeldRequest>();
  const outstanding = new Set<Promise<unknown>>();
  let tab = skillFileTabId({ scope: 'project', name: SOURCE, path: 'references/guide.md' });
  const originalTab = tab;

  editor.remapTabIds.mockImplementation((remap) => {
    tab = remap(tab);
  });
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  onTestFinished(async () => {
    try {
      cleanup();
      await Promise.allSettled(outstanding);
      await vi.runAllTimersAsync();
      toast.clearAll();
    } finally {
      switchBrainScope({ brainPath: null });
      setBrowserBrainId(null);
      window.history.replaceState(null, '', originalUrl);
      routePublicApiRequests(window, (_scope, url, init, via) => (via ?? fetch)(url, init));
      editor.openTarget.mockClear();
      editor.remapTabIds.mockReset();
      vi.useRealTimers();
    }
  });

  installClients(createWebClients({ cloudServer: server, onSignedIn: () => {} }));
  routePublicApiRequests(window, async (_scope, url, init, via) => {
    const path = new URL(url, location.origin).pathname;
    const [, brainId, route] = /^\/brains\/[^/]+\/v1\/brains\/([^/]+)\/(.+)$/u.exec(path) ?? [];
    if (brainId === undefined) return (via ?? fetch)(url, init);
    if (route === 'skills' && init.method === 'GET') {
      requests.push({ method: 'GET', path });
      const names = listNames.get(brainId) ?? expect.unreachable('unexpected brain list');
      return Response.json({
        items: names.map(skill),
        nextCursor: null,
        etag: null,
        hostAliases: {},
      });
    }
    if (route === `skills/${SOURCE}` && init.method === 'GET') {
      requests.push({ method: 'GET', path });
      const read = copyReads.get(brainId) ?? expect.unreachable('unexpected copy read');
      copyReads.delete(brainId);
      read.started(init.signal ?? null);
      return read.answer(init.signal ?? null);
    }
    if (route === `skills/${SOURCE}/rename` && init.method === 'POST') {
      requests.push({ method: 'POST', path });
      const post = posts.get(brainId) ?? expect.unreachable('unexpected rename');
      posts.delete(brainId);
      post.started(init.signal ?? null);
      return post.answer(init.signal ?? null);
    }
    return (via ?? fetch)(url, init);
  });

  function show(brainId: string, names: string[]) {
    const brainPath = `/projects/${brainId}`;
    listNames.set(brainId, names);
    switchBrainScope({ brainPath });
    window.history.replaceState(null, '', `${brainPath}#/.agents/skills/old-name/SKILL.md`);
    setBrowserBrainId(brainId);
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server, accountId: 'test' },
        workspaceId: 'test',
        brainId: parseCloudBrainId(brainId) ?? expect.unreachable('expected a cloud brain ID'),
      },
      name: 'Test brain',
    });
    tab = originalTab;
    editor.openTarget.mockClear();
  }

  function renameFrom(host?: string) {
    const hook = renderHook(useRenameSkill, { wrapper: Locale });
    const result = hook.result.current(
      { scope: 'project', name: SOURCE, ...(host === undefined ? {} : { host }) },
      DESTINATION,
    );
    outstanding.add(result);
    return {
      result,
      unmount: hook.unmount,
      async settled() {
        const outcome = await act(() => result);
        outstanding.delete(result);
        return outcome;
      },
    };
  }

  async function reached<T>(request: Promise<T>, result: Promise<unknown>, what: string) {
    return Promise.race([
      request,
      result.then((ended) => {
        expect.unreachable(`rename ended before ${what}: ${JSON.stringify(ended)}`);
      }),
    ]);
  }

  async function startRename(brainId: string) {
    const started = Promise.withResolvers<AbortSignal | null>();
    const answer = Promise.withResolvers<Response>();
    posts.set(brainId, { started: started.resolve, answer: () => answer.promise });
    const rename = renameFrom();
    onTestFinished(() => {
      answer.resolve(Response.json(skill(DESTINATION)));
    });
    const signal = await reached(started.promise, rename.result, 'sending its POST');
    rename.unmount();
    return {
      signal: () => signal,
      answer: (response: Response) => answer.resolve(response),
      settled: rename.settled,
      async finish() {
        answer.resolve(Response.json(skill(DESTINATION)));
        return rename.settled();
      },
    };
  }

  async function startCutRename(brainId: string, at: 'copy read' | 'write') {
    const started = Promise.withResolvers<AbortSignal | null>();
    const held = Promise.withResolvers<Response>();
    (at === 'write' ? posts : copyReads).set(brainId, {
      started: started.resolve,
      answer: (signal) => untilAborted(signal, held.promise),
    });
    const rename = renameFrom(at === 'copy read' ? 'agents' : undefined);
    onTestFinished(() => {
      held.reject(new DOMException('The test ended.', 'AbortError'));
    });
    const signal = await reached(started.promise, rename.result, `reaching its ${at}`);
    rename.unmount();
    return { signal, settled: rename.settled };
  }

  async function showList(names: string[]) {
    const reader = renderHook(useSkills);
    await vi.waitFor(() => {
      expect(listed(reader.result.current), JSON.stringify(requests)).toEqual(names);
    });
    return {
      names: () => listed(reader.result.current),
      current: () => isSkillsListCurrent(reader.result.current.generation),
      unmount: reader.unmount,
    };
  }

  async function readList(names: string[]) {
    const reader = await showList(names);
    reader.unmount();
  }

  async function finishCurrentRename(
    rename: Awaited<ReturnType<typeof startRename>>,
    brainId: string,
  ) {
    listNames.set(brainId, [DESTINATION]);
    expect(await rename.finish()).toMatchObject({ ok: true, committed: true });
    await readList([DESTINATION]);
    await act(() => vi.advanceTimersToNextTimerAsync());
    expect(holds()).toEqual(released);
    expect(requests.filter(({ method }) => method === 'POST').at(-1)).toEqual({
      method: 'POST',
      path: `/brains/${brainId}/v1/brains/${brainId}/skills/${SOURCE}/rename`,
    });
  }

  return {
    show,
    startRename,
    startCutRename,
    showList,
    readList,
    finishCurrentRename,
    requests,
    tab: () => tab,
    originalTab,
    publishList: (brainId: string, names: string[]) => {
      listNames.set(brainId, names);
      emitSkillsChanged();
    },
  };
}

test.each([
  { landing: 'another brain', brainId: NEXT_BRAIN },
  { landing: 'the same brain reopened', brainId: FIRST_BRAIN },
])('a delayed project rename leaves $landing alone', async ({ brainId }) => {
  const fixture = renameFixture();
  fixture.show(FIRST_BRAIN, [SOURCE]);
  const firstLifetime = getBrainScopeSignal();
  const first = await fixture.startRename(FIRST_BRAIN);
  expect(holds()).toEqual(pending);
  expect(fixture.requests[0]).toEqual({
    method: 'POST',
    path: `/brains/${FIRST_BRAIN}/v1/brains/${FIRST_BRAIN}/skills/${SOURCE}/rename`,
  });

  fixture.show(NEXT_BRAIN, [SOURCE, 'next-brain-notes']);
  if (brainId === FIRST_BRAIN) fixture.show(FIRST_BRAIN, [SOURCE, 'reopened-brain-notes']);
  expect(firstLifetime.aborted).toBe(true);
  const marker = brainId === FIRST_BRAIN ? 'reopened-brain-notes' : 'next-brain-notes';
  await fixture.readList([SOURCE, marker]);
  const current = await fixture.startRename(brainId);
  expect(holds()).toEqual(pending);
  const requestCount = fixture.requests.length;

  await first.finish();
  await act(() => vi.runAllTimersAsync());

  expect.soft(fixture.requests.slice(requestCount), 'requests from the ended rename').toEqual([]);
  expect.soft(holds(), 'the current rename still owns both names').toEqual(pending);
  expect.soft(fixture.tab(), 'the current tab stays on its own skill').toBe(fixture.originalTab);
  expect.soft(editor.openTarget.mock.calls, 'no retarget from the ended rename').toEqual([]);
  await fixture.finishCurrentRename(current, brainId);
});

test('a project rename awaiting its list does not read the next brain after a skills change', async ({
  signal,
}) => {
  const fixture = renameFixture();
  fixture.show(FIRST_BRAIN, [SOURCE]);
  const firstLifetime = getBrainScopeSignal();
  const first = await fixture.startRename(FIRST_BRAIN);
  expect(await first.finish()).toMatchObject({ ok: true, committed: true });
  await fixture.readList([SOURCE]);
  expect(holds()).toEqual(pending);
  expect(fixture.requests.map(({ method }) => method)).toEqual(['POST', 'GET']);

  fixture.show(NEXT_BRAIN, [SOURCE, 'next-brain-notes']);
  expect(firstLifetime.aborted).toBe(true);
  await fixture.readList([SOURCE, 'next-brain-notes']);
  const nextBrainRead = {
    method: 'GET',
    path: `/brains/${NEXT_BRAIN}/v1/brains/${NEXT_BRAIN}/skills`,
  };
  const nextBrainReads = () => fixture.requests.filter(({ path }) => path === nextBrainRead.path);
  await vi.dynamicImportSettled();
  await framesPassed(signal);
  expect(nextBrainReads()).toEqual([nextBrainRead]);

  act(emitSkillsChanged);
  await vi.dynamicImportSettled();
  await framesPassed(signal);

  expect
    .soft(nextBrainReads(), 'an extra GET after the event came from the ended rename')
    .toEqual([nextBrainRead]);

  const current = await fixture.startRename(NEXT_BRAIN);
  expect(holds()).toEqual(pending);
  await act(() => vi.runAllTimersAsync());
  expect.soft(holds(), 'the earlier waiter cannot release the current names').toEqual(pending);
  await fixture.finishCurrentRename(current, NEXT_BRAIN);
});

test('a project rename stays pending in the same brain until the new name appears', async () => {
  const fixture = renameFixture();
  fixture.show(FIRST_BRAIN, [SOURCE]);
  const first = await fixture.startRename(FIRST_BRAIN);
  expect(await first.finish()).toMatchObject({ ok: true, committed: true });
  await fixture.readList([SOURCE]);
  expect(holds()).toEqual(pending);

  act(() => fixture.publishList(FIRST_BRAIN, [DESTINATION]));
  await fixture.readList([DESTINATION]);
  await act(() => vi.advanceTimersToNextTimerAsync());

  expect(holds()).toEqual(released);
});

test('leaving a brain clears its pending rename and keeps its delayed notice out of the next brain', async () => {
  const fixture = renameFixture();
  fixture.show(FIRST_BRAIN, [SOURCE]);
  const firstLifetime = getBrainScopeSignal();
  const first = await fixture.startRename(FIRST_BRAIN);
  expect(holds()).toEqual(pending);

  fixture.show(NEXT_BRAIN, [SOURCE]);
  expect(firstLifetime.aborted).toBe(true);
  expect.soft(holds(), 'the next brain starts without the old rename holds').toEqual(released);
  expect(hasActiveNotices()).toBe(false);

  expect(await first.finish()).toMatchObject({ ok: true, committed: true });
  expect.soft(hasActiveNotices(), 'the old rename leaves no notice in the next brain').toBe(false);
  await act(() => vi.runAllTimersAsync());
  toast.clearAll();

  const current = await fixture.startRename(NEXT_BRAIN);
  expect(hasActiveNotices()).toBe(false);
  await fixture.finishCurrentRename(current, NEXT_BRAIN);
  expect(hasActiveNotices(), 'the current rename publishes its notice').toBe(true);
});

test.for([{ at: 'write' }, { at: 'copy read' }] as const)(
  'a project rename cut short at its $at by leaving the brain ends silently and leaves the next brain alone',
  async ({ at }, { signal }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warn.mockRestore());
    const fixture = renameFixture();
    fixture.show(FIRST_BRAIN, [SOURCE]);
    const firstLifetime = getBrainScopeSignal();
    const first = await fixture.startCutRename(FIRST_BRAIN, at);
    expect(holds()).toEqual(pending);
    expect(fixture.requests).toEqual([
      at === 'write' ? renameWrite(FIRST_BRAIN) : copyRead(FIRST_BRAIN),
    ]);
    expect(first.signal?.aborted, `the ${at} is in flight before the switch`).toBe(false);

    fixture.show(NEXT_BRAIN, [SOURCE, 'next-brain-notes']);
    expect(firstLifetime.aborted).toBe(true);
    expect(first.signal?.aborted, `leaving the brain aborts the ${at}`).toBe(true);
    expect.soft(holds(), 'leaving the brain releases the rename holds').toEqual(released);
    const list = await fixture.showList([SOURCE, 'next-brain-notes']);

    await first.settled();
    await act(() => vi.runAllTimersAsync());
    await vi.dynamicImportSettled();
    await framesPassed(signal);

    expect
      .soft(
        fixture.requests.filter(({ method }) => method === 'POST'),
        at === 'write' ? 'the write is sent once' : 'a rename cut before its write never sends it',
      )
      .toEqual(at === 'write' ? [renameWrite(FIRST_BRAIN)] : []);
    expect
      .soft(
        fixture.requests.filter(({ path }) => path.startsWith(`/brains/${NEXT_BRAIN}/`)),
        'the next brain sees only its own list read',
      )
      .toEqual([listRead(NEXT_BRAIN)]);
    expect.soft(list.current(), 'the next brain list stays current').toBe(true);
    expect.soft(hasActiveNotices(), 'the cut rename shows no notice').toBe(false);
    expect.soft(holds(), 'the cut rename leaves no hold behind').toEqual(released);
    expect.soft(fixture.tab(), 'the tab stays on its skill').toBe(fixture.originalTab);
    expect.soft(editor.openTarget.mock.calls, 'no retarget from the cut rename').toEqual([]);
    list.unmount();

    const current = await fixture.startRename(NEXT_BRAIN);
    expect(holds()).toEqual(pending);
    await fixture.finishCurrentRename(current, NEXT_BRAIN);
    expect(hasActiveNotices(), 'the current rename publishes its notice').toBe(true);
  },
);

test.for([
  {
    reply: 'a completed rename',
    status: 200,
    body: skill(DESTINATION) as unknown,
    outcome: 'renamed',
  },
  {
    reply: 'a committed rename that did not finish',
    status: answers.placement.status,
    body: answers.placement.body as unknown,
    outcome: 'unfinished',
  },
] as const)(
  '$reply read after leaving the brain keeps the next brain list current until a current change',
  async ({ status, body, outcome }, { signal }) => {
    const fixture = renameFixture();
    fixture.show(FIRST_BRAIN, [SOURCE]);
    const first = await fixture.startRename(FIRST_BRAIN);
    const reply = heldBodyReply(status, body);
    first.answer(reply.response);
    await reply.reading;

    fixture.show(NEXT_BRAIN, [SOURCE, 'next-brain-notes']);
    expect(first.signal()?.aborted, 'the reply arrived before the switch').toBe(false);
    expect(holds()).toEqual(released);
    const list = await fixture.showList([SOURCE, 'next-brain-notes']);
    const nextBrainReads = () =>
      fixture.requests.filter(({ path }) => path === listRead(NEXT_BRAIN).path);
    expect(nextBrainReads()).toEqual([listRead(NEXT_BRAIN)]);
    expect(list.current()).toBe(true);

    reply.deliver();
    expect(await first.settled()).toMatchObject({ ok: true, outcome });
    expect.soft(list.current(), 'the reply leaves the next brain list current').toBe(true);
    await vi.dynamicImportSettled();
    await framesPassed(signal);
    expect
      .soft(nextBrainReads(), 'the reply causes no read of the next brain')
      .toEqual([listRead(NEXT_BRAIN)]);
    expect.soft(hasActiveNotices(), 'the reply shows no notice').toBe(false);
    expect.soft(holds(), 'the reply takes no hold').toEqual(released);
    expect.soft(editor.openTarget.mock.calls, 'no retarget from the reply').toEqual([]);

    act(() => fixture.publishList(NEXT_BRAIN, [SOURCE, 'next-brain-notes', 'fresh-notes']));
    expect(list.current(), 'a current change still invalidates the list').toBe(false);
    await vi.waitFor(() => {
      expect(list.names()).toEqual([SOURCE, 'next-brain-notes', 'fresh-notes']);
    });
    expect(nextBrainReads()).toEqual([listRead(NEXT_BRAIN), listRead(NEXT_BRAIN)]);
    expect(list.current()).toBe(true);
    list.unmount();
  },
);

test('a list wait ended by leaving the brain cannot release a same-name rename started as the next brain opens', async () => {
  const fixture = renameFixture();
  fixture.show(FIRST_BRAIN, [SOURCE]);
  const first = await fixture.startRename(FIRST_BRAIN);
  expect(await first.finish()).toMatchObject({ ok: true, committed: true });
  await fixture.readList([SOURCE]);
  expect(holds()).toEqual(pending);

  fixture.show(NEXT_BRAIN, [SOURCE]);
  const current = await fixture.startRename(NEXT_BRAIN);
  await act(() => vi.runAllTimersAsync());

  expect
    .soft(holds(), 'the ended wait leaves the current rename holding both names')
    .toEqual(pending);
  await fixture.finishCurrentRename(current, NEXT_BRAIN);
});

test.for([{ ending: 'the new name is listed' }, { ending: 'its wait runs out' }] as const)(
  'a same-brain rename stops reading the list once $ending',
  async ({ ending }, { signal }) => {
    const fixture = renameFixture();
    fixture.show(FIRST_BRAIN, [SOURCE]);
    const first = await fixture.startRename(FIRST_BRAIN);
    expect(await first.finish()).toMatchObject({ ok: true, committed: true });
    await fixture.readList([SOURCE]);
    expect(holds()).toEqual(pending);

    const shown = ending === 'the new name is listed' ? [DESTINATION] : [SOURCE];
    if (ending === 'the new name is listed') {
      act(() => fixture.publishList(FIRST_BRAIN, shown));
      await fixture.readList(shown);
      await act(() => vi.advanceTimersToNextTimerAsync());
    } else {
      await act(() => vi.runAllTimersAsync());
    }
    expect(holds(), `the rename releases its names once ${ending}`).toEqual(released);

    const listReads = () => fixture.requests.filter(({ method }) => method === 'GET');
    const before = listReads().length;
    act(emitSkillsChanged);
    await vi.dynamicImportSettled();
    await framesPassed(signal);
    expect
      .soft(listReads(), 'the ended wait reads nothing after a later change')
      .toHaveLength(before);

    const changed = [...shown, 'fresh-notes'];
    act(() => fixture.publishList(FIRST_BRAIN, changed));
    await fixture.readList(changed);
    expect(listReads(), 'a list reader still reads after a later change').toHaveLength(before + 1);
  },
);
