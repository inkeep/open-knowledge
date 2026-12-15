import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { type DeviceBrainId, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type { FolderSyncReply } from '@inkeep/openknowledge-core/server';
import {
  type BrainCreateRequest,
  LocalBrainsResultSchema,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { emptyState, forgetBrainRecords, recordRecentBrain } from '../state-store.ts';
import {
  type InstalledStandIns,
  installWithStandIns,
  readyReply,
} from '../window-states/shell-window-main.test-helper.ts';
import type { DeviceBrainIdentity } from './brain-opener.ts';

function deviceBrainId(): DeviceBrainId {
  const brainId = parseDeviceBrainId(randomUUID());
  if (brainId === undefined) throw new Error('a fresh UUID is a brain id');
  return brainId;
}

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

function dispatch(installed: InstalledStandIns, window: number, request: unknown) {
  return installed.ipc.invoke(
    'ok:local-brains:dispatch',
    installed.registry.eventFrom(window),
    request,
  ) as Promise<unknown>;
}

function openEvents(installed: InstalledStandIns) {
  return installed.registry.sent
    .filter((sent) => sent.channel === 'ok:local-brains:open-event')
    .map((sent) => sent.payload);
}

const CREATE: Omit<BrainCreateRequest, 'waiterId'> = {
  parent: '/Users/someone/Documents',
  name: 'Recipes',
  initialName: 'Recipes',
  editors: [],
};

describe('opening a local brain by its id', () => {
  test("answers ready with the server's address, and passes each progress frame to the window that waits", async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const opened = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    const start = await installed.starts.nextStart();
    expect(start.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'id', projectId: brainId },
      serverOptions: { terminalAuthAvailable: false },
    });
    start.progress({ projectId: brainId, phase: 'importing', done: 3, total: 10 });
    start.answer(readyReply('/Users/someone/Notes', 51234));
    expect(await opened).toEqual({
      kind: 'open',
      result: { kind: 'ready', origin: 'http://127.0.0.1:51234' },
    });
    expect(openEvents(installed)).toEqual([
      { kind: 'progress', waiterId: 'w1', progress: { phase: 'importing', done: 3, total: 10 } },
    ]);
  });

  test('waits while the background process cannot be reached, and sends the open again once it runs', async () => {
    const installed = installWithStandIns({}, 'could-not-start');
    installed.registry.open(1);
    let answer: unknown = 'none';
    void dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId: deviceBrainId() }).then(
      (result) => {
        answer = result;
      },
    );
    const first = await installed.starts.nextStart();
    first.answer({
      kind: 'failed',
      failure: {
        kind: 'background-unavailable',
        status: 'could-not-start',
        message: 'not running',
      },
    });
    await settled();
    expect(answer).toBe('none');
    expect(installed.starts.requests).toHaveLength(1);
    installed.host.setStatus('running');
    const second = await installed.starts.nextStart();
    expect(second.request.waiterId).toBe(first.request.waiterId);
    second.answer(readyReply('/Users/someone/Notes'));
    await settled();
    expect(answer).toMatchObject({ kind: 'open', result: { kind: 'ready' } });
  });

  test('sends the open again after the control connection drops and comes back', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    const first = await installed.starts.nextStart();
    installed.host.setStatus('could-not-start');
    first.answer({
      kind: 'failed',
      failure: { kind: 'background-disconnected', message: 'stopped' },
    });
    await settled();
    expect(installed.starts.requests).toHaveLength(1);
    installed.host.setStatus('running');
    const resent = await installed.starts.nextStart();
    expect(resent.request).toEqual(first.request);
    resent.answer(readyReply('/Users/someone/Notes'));
    expect(await opened).toMatchObject({ result: { kind: 'ready' } });
  });

  test('an older server that is still stopping is a wait, after which the open is sent again', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const installed = installWithStandIns();
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: { kind: 'older-server-stopping', message: 'stopping', holderPid: 300 },
    });
    await settled();
    expect(installed.starts.requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersToNextTimerAsync();
    (await installed.starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    expect(await opened).toMatchObject({ result: { kind: 'ready' } });
  });

  test('a failure reaches the page as its kind, with the message to show', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'project-folder-missing',
        message: 'The folder is missing.',
        folder: '/Users/someone/Moved',
      },
    });
    expect(await opened).toEqual({
      kind: 'open',
      result: {
        kind: 'failed',
        failure: { kind: 'folder-not-found', folder: '/Users/someone/Moved' },
      },
    });
  });

  test('leaving a wait answers stopped waiting and tells the background process, which keeps the start', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    const start = await installed.starts.nextStart();
    expect(await dispatch(installed, 1, { kind: 'leave', waiterId: 'w1' })).toEqual({
      kind: 'leave',
      result: null,
    });
    expect(await opened).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    expect(installed.starts.left).toEqual([start.request.waiterId]);
    expect(installed.starts.canceled).toEqual([]);
  });

  test("a person's Cancel asks the background process to stop the start", async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    const start = await installed.starts.nextStart();
    await dispatch(installed, 1, { kind: 'cancel', waiterId: 'w1' });
    expect(await opened).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    expect(installed.starts.canceled).toEqual([start.request.waiterId]);
  });

  test("a person's Cancel while the background process is away stops the start it left running once it runs again", async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const opened = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    const first = await installed.starts.nextStart();
    installed.host.setStatus('could-not-start');
    first.answer({
      kind: 'failed',
      failure: { kind: 'background-disconnected', message: 'stopped' },
    });
    await settled();
    await dispatch(installed, 1, { kind: 'cancel', waiterId: 'w1' });
    expect(await opened).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    installed.host.setStatus('running');
    await settled();
    expect(installed.starts.requests).toHaveLength(2);
    const rejoin = await installed.starts.nextStart();
    expect(rejoin.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'id', projectId: brainId },
    });
    expect(rejoin.request.waiterId).not.toBe(first.request.waiterId);
    expect(installed.starts.canceled).toEqual([]);
    rejoin.progress({ projectId: brainId, phase: 'importing', done: 3, total: 10 });
    expect(installed.starts.canceled).toEqual([rejoin.request.waiterId]);
    await settled();
    expect(installed.starts.requests).toHaveLength(2);
  });

  test('an open sent again after a drop during a takeover joins the running start instead of taking over again', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const refused = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'other-channel-holder',
        message: 'Another build is serving this brain.',
        holderPid: 812,
        holderChannel: 'stable',
        holderKind: 'interactive',
        selfChannel: 'cloud',
      },
    });
    await refused;
    const takeover = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w2',
      brainId,
      stopHolder: true,
    });
    const stopping = await installed.starts.nextStart();
    installed.host.setStatus('could-not-start');
    stopping.answer({
      kind: 'failed',
      failure: { kind: 'background-disconnected', message: 'stopped' },
    });
    await settled();
    installed.host.setStatus('running');
    const resent = await installed.starts.nextStart();
    expect(resent.request).toEqual({
      mode: 'start-or-reuse',
      target: { kind: 'id', projectId: brainId },
      waiterId: stopping.request.waiterId,
      serverOptions: stopping.request.serverOptions,
    });
    resent.answer(readyReply('/Users/someone/Notes'));
    expect(await takeover).toMatchObject({ result: { kind: 'ready' } });
  });

  test('disposing ends every wait: an open waiting for the background process answers stopped waiting and is never sent again', async () => {
    const installed = installWithStandIns({}, 'could-not-start');
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'background-unavailable',
        status: 'could-not-start',
        message: 'not running',
      },
    });
    await settled();
    installed.main.dispose();
    await settled();
    expect(installed.starts.requests).toHaveLength(1);
    expect(await opened).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    installed.host.setStatus('running');
    await settled();
    expect(installed.starts.requests).toHaveLength(1);
  });

  test('leaving while the background process is not running ends the wait without sending again', async () => {
    const installed = installWithStandIns({}, 'could-not-start');
    installed.registry.open(1);
    const opened = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w1',
      brainId: deviceBrainId(),
    });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'background-unavailable',
        status: 'could-not-start',
        message: 'not running',
      },
    });
    await settled();
    await dispatch(installed, 1, { kind: 'leave', waiterId: 'w1' });
    expect(await opened).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    installed.host.setStatus('running');
    await settled();
    expect(installed.starts.requests).toHaveLength(1);
  });

  test('an open that repeats a wait id the window still waits on ends the earlier wait', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const earlier = dispatch(installed, 1, { kind: 'open', waiterId: 'w', brainId });
    const first = await installed.starts.nextStart();
    const later = dispatch(installed, 1, { kind: 'open', waiterId: 'w', brainId });
    expect(await earlier).toEqual({ kind: 'open', result: { kind: 'stopped-waiting' } });
    expect(installed.starts.left).toEqual([first.request.waiterId]);
    (await installed.starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    expect(await later).toMatchObject({ result: { kind: 'ready' } });
  });

  test("a window that closes leaves its waits and nobody else's", async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    installed.registry.open(2);
    const brainId = deviceBrainId();
    void dispatch(installed, 1, { kind: 'open', waiterId: 'w', brainId });
    const closing = await installed.starts.nextStart();
    const staying = dispatch(installed, 2, { kind: 'open', waiterId: 'w', brainId });
    const kept = await installed.starts.nextStart();
    installed.registry.close(1);
    expect(installed.starts.left).toEqual([closing.request.waiterId]);
    kept.answer(readyReply('/Users/someone/Notes'));
    expect(await staying).toMatchObject({ result: { kind: 'ready' } });
  });

  test('an id this computer does not know is forgotten from what main keeps for it', async () => {
    const forgotten: unknown[] = [];
    const installed = installWithStandIns({ forgetBrain: (brain) => forgotten.push(brain) });
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const opened = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: { kind: 'project-not-found', message: `No brain with the id ${brainId}.` },
    });
    expect(await opened).toEqual({
      kind: 'open',
      result: {
        kind: 'failed',
        failure: { kind: 'not-on-this-computer', message: `No brain with the id ${brainId}.` },
      },
    });
    expect(forgotten).toEqual([{ host: 'device', brainId }]);
  });

  test('a held brain can be taken over only by asking to stop the holder main was told about', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    const brainId = deviceBrainId();
    const refused = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'other-channel-holder',
        message: 'Another build is serving this brain.',
        holderPid: 812,
        holderChannel: 'stable',
        holderKind: 'interactive',
        selfChannel: 'cloud',
      },
    });
    expect(await refused).toEqual({
      kind: 'open',
      result: {
        kind: 'failed',
        failure: {
          kind: 'held-by-another-app',
          message: 'Another build is serving this brain.',
          canStopHolder: true,
        },
      },
    });
    const takeover = dispatch(installed, 1, {
      kind: 'open',
      waiterId: 'w2',
      brainId,
      stopHolder: true,
    });
    const start = await installed.starts.nextStart();
    expect(start.request).toMatchObject({
      mode: 'stop-holder',
      holder: { pid: 812, channel: 'stable' },
      target: { kind: 'id', projectId: brainId },
    });
    start.answer(readyReply('/Users/someone/Notes'));
    expect(await takeover).toMatchObject({ result: { kind: 'ready' } });
  });
});

describe('opening a folder', () => {
  function pickedFolder(name: string): string {
    const root = mkdtempSync(join(tmpdir(), 'ok-local-brains-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, name);
    mkdirSync(folder);
    return folder;
  }

  function withFolder(
    answers: readonly FolderOwnerLookup[],
    picked: string | null = '/Users/someone/Picked',
    reimport = true,
  ) {
    const asked: string[] = [];
    let next = 0;
    const installed = installWithStandIns({
      dialogs: {
        pickFolder: async () => picked,
        confirmReimport: async () => reimport,
      },
      lookupFolderOwner: async (folder) => {
        asked.push(folder);
        const answer = answers[Math.min(next, answers.length - 1)];
        next += 1;
        if (answer === undefined) throw new Error('the test gives at least one answer');
        return answer;
      },
    });
    installed.registry.open(1);
    return { installed, asked };
  }

  async function confirmPickedFolder(installed: InstalledStandIns) {
    const answer = LocalBrainsResultSchema.parse(
      await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'browse' }),
    );
    if (answer.kind !== 'open-folder' || answer.result.kind !== 'selected')
      throw new Error('Expected an ordinary folder');
    return dispatch(installed, 1, {
      kind: 'open-folder',
      waiterId: 'f',
      selection: { id: answer.result.id },
    });
  }

  test('a dismissed picker answers dismissed and starts nothing', async () => {
    const { installed } = withFolder([], null);
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'dismissed' },
    });
    expect(installed.starts.requests).toEqual([]);
  });

  test('a folder no brain owns is set up by its start, and the page learns the new id once', async () => {
    const brainId = deviceBrainId();
    const folder = pickedFolder('Picked');
    const { installed, asked } = withFolder(
      [
        { kind: 'untied', asked: folder },
        { kind: 'untied', asked: folder },
        { kind: 'local-brain', projectId: brainId, folder, asked: folder },
      ],
      folder,
    );
    const opened = confirmPickedFolder(installed);
    const start = await installed.starts.nextStart();
    expect(start.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'folder', folder },
    });
    start.progress({ projectId: brainId, phase: 'scanning', done: 0, total: 0 });
    start.progress({ projectId: brainId, phase: 'importing', done: 1, total: 4 });
    await settled();
    start.answer(readyReply(folder, 51000));
    expect(await opened).toEqual({
      kind: 'open-folder',
      result: { kind: 'ready', origin: 'http://127.0.0.1:51000', brainId },
    });
    const events = openEvents(installed);
    expect(events[0]).toEqual({ kind: 'importing', waiterId: 'f', folder });
    expect(events.filter((event) => (event as { kind: string }).kind === 'progress')).toEqual([
      { kind: 'progress', waiterId: 'f', progress: { phase: 'scanning', done: 0, total: 0 } },
      { kind: 'progress', waiterId: 'f', progress: { phase: 'importing', done: 1, total: 4 } },
    ]);
    expect(events.filter((event) => (event as { kind: string }).kind === 'identified')).toEqual([
      { kind: 'identified', waiterId: 'f', brainId },
    ]);
    expect(installed.main.localBrainServer({ host: 'device', brainId })).toMatchObject({ folder });
    expect(asked).toEqual([folder, folder]);
  });

  test('a new brain that reported progress cannot install a server serving another brain', async () => {
    const folder = pickedFolder('Picked');
    const { installed } = withFolder([{ kind: 'untied', asked: folder }], folder);
    const opened = confirmPickedFolder(installed);
    const start = await installed.starts.nextStart();
    const first = deviceBrainId();
    start.progress({ projectId: first, phase: 'scanning', done: 0, total: 0 });
    const other = deviceBrainId();
    start.answer({ ...readyReply(folder), projectId: other });
    expect(await opened).toMatchObject({
      result: { kind: 'failed', failure: { kind: 'cannot-open', message: null } },
    });
    expect(installed.main.localBrainServer({ host: 'device', brainId: first })).toBeNull();
    expect(installed.main.localBrainServer({ host: 'device', brainId: other })).toBeNull();
  });

  test("a brain's folder is started by that folder, the page is sent to the brain, and main stops waiting once the window opens it by id", async () => {
    const brainId = deviceBrainId();
    const { installed } = withFolder([
      {
        kind: 'local-brain',
        projectId: brainId,
        folder: '/Users/someone/Notes',
        asked: '/Users/someone/Notes/inside',
      },
    ]);
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'brain', brain: { host: 'device', brainId }, enclosing: true },
    });
    const byFolder = await installed.starts.nextStart();
    expect(byFolder.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'folder', folder: '/Users/someone/Notes' },
    });
    expect(installed.starts.left).toEqual([]);
    const byId = dispatch(installed, 1, { kind: 'open', waiterId: 'b', brainId });
    const joined = await installed.starts.nextStart();
    expect(installed.starts.left).toEqual([byFolder.request.waiterId]);
    joined.answer(readyReply('/Users/someone/Notes'));
    expect(await byId).toMatchObject({ result: { kind: 'ready' } });
  });

  test("a Cloud brain's synced folder opens that brain when someone is signed in, and asks for a sign-in otherwise", async () => {
    const answer: FolderOwnerLookup = {
      kind: 'cloud-folder',
      projectUrl: 'https://cloud.example.test/brains/0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10',
      folder: '/Users/someone/Synced',
      asked: '/Users/someone/Synced',
    };
    const brain = {
      host: 'cloud',
      server: 'https://cloud.example.test',
      brainId: '0b8e7f6a-2a52-4d49-9a4e-5d9e3c6c7f10',
    };
    const { installed } = withFolder([answer]);
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'brain', brain, enclosing: false },
    });
    const signedOut = installWithStandIns({
      dialogs: { pickFolder: async () => answer.asked, confirmReimport: async () => false },
      lookupFolderOwner: async () => answer,
      signedIn: async () => 'signed-out',
    });
    signedOut.registry.open(1);
    expect(await dispatch(signedOut, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'needs-sign-in', folder: '/Users/someone/Synced', brain },
    });
    expect(signedOut.starts.requests).toEqual([]);
  });

  test('a folder that cannot be told apart shows cannot open', async () => {
    const { installed } = withFolder(
      [{ kind: 'unreadable', detail: 'the folder list is unreadable' }],
      pickedFolder('Picked'),
    );
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'failed', failure: { kind: 'cannot-open', message: null } },
    });
  });

  test('a folder whose brain cannot be opened shows the refusal the folder check gives, word for word', async () => {
    const refusal =
      'The brain for /Users/someone/Picked was made by an earlier version of OpenKnowledge and can no longer be opened.';
    const { installed } = withFolder(
      [{ kind: 'refused', message: refusal }],
      pickedFolder('Picked'),
    );
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'failed', failure: { kind: 'cannot-open', message: refusal } },
    });
    expect(installed.starts.requests).toEqual([]);
  });

  test("a folder whose brain's database is gone is re-imported when the person agrees", async () => {
    const brainId = deviceBrainId();
    const folder = pickedFolder('Copied');
    const { installed } = withFolder(
      [
        { kind: 'untied', asked: folder },
        { kind: 'untied', asked: folder },
        { kind: 'local-brain', projectId: brainId, folder, asked: folder },
      ],
      folder,
    );
    const opened = confirmPickedFolder(installed);
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'project-database-missing',
        message: 'missing',
        databasePath: '/db/brain.sqlite',
      },
    });
    const reimport = await installed.starts.nextStart();
    expect(reimport.request).toMatchObject({
      mode: 'reimport',
      target: { kind: 'folder', folder },
    });
    reimport.answer({ ...readyReply(folder), projectId: brainId });
    expect(await opened).toMatchObject({ result: { kind: 'ready', brainId } });
  });
  test("a folder whose brain's database is gone is left as it is when the person declines to re-import it", async () => {
    const folder = pickedFolder('Copied');
    const { installed } = withFolder([{ kind: 'untied', asked: folder }], folder, false);
    const opened = confirmPickedFolder(installed);
    (await installed.starts.nextStart()).answer({
      kind: 'failed',
      failure: {
        kind: 'project-database-missing',
        message: 'missing',
        databasePath: '/db/brain.sqlite',
      },
    });
    expect(await opened).toEqual({ kind: 'open-folder', result: { kind: 'dismissed' } });
    expect(installed.starts.requests).toHaveLength(1);
  });

  test('opening another folder stops waiting on the brain folder the window was handed before', async () => {
    const brainId = deviceBrainId();
    const picks: (string | null)[] = ['/Users/someone/Notes', null];
    const installed = installWithStandIns({
      dialogs: {
        pickFolder: async () => picks.shift() ?? null,
        confirmReimport: async () => true,
      },
      lookupFolderOwner: async (folder) => ({
        kind: 'local-brain',
        projectId: brainId,
        folder,
        asked: folder,
      }),
    });
    installed.registry.open(1);
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f1' })).toMatchObject({
      result: { kind: 'brain' },
    });
    const held = await installed.starts.nextStart();
    expect(installed.starts.left).toEqual([]);
    expect(await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'f2' })).toEqual({
      kind: 'open-folder',
      result: { kind: 'dismissed' },
    });
    expect(installed.starts.left).toEqual([held.request.waiterId]);
  });
});

describe('making a Cloud brain from a browsed folder', () => {
  test('asks the background process to make the brain from the folder the window browsed to, and answers where the brain is', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ok-create-from-folder-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const folder = join(root, 'Field notes');
    mkdirSync(folder);
    const reply: FolderSyncReply = {
      kind: 'report',
      report: {
        result: 'synced',
        created: true,
        brain: {
          id: '0195ca00-0000-7000-8000-0000000000a1',
          name: 'Trip journal',
          alias: 'trip-journal',
          qualifiedName: 'acme/trip-journal',
          url: 'https://cloud.example.com',
        },
        folder,
        phase: null,
        pending: 0,
        next: '',
      },
    };
    const installed = installWithStandIns({
      dialogs: { pickFolder: async () => folder, confirmReimport: async () => false },
    });
    installed.registry.open(1);
    installed.host.answerAsks(async () => ({ answered: true, reply }));
    const browsed = LocalBrainsResultSchema.parse(
      await dispatch(installed, 1, { kind: 'open-folder', waiterId: 'browse' }),
    );
    if (browsed.kind !== 'open-folder' || browsed.result.kind !== 'selected')
      throw new Error('Expected an ordinary folder');

    expect(
      await dispatch(installed, 1, {
        kind: 'create-from-folder',
        waiterId: 'make',
        selection: { id: browsed.result.id },
        name: 'Trip journal',
        workspaceId: 'org-acme',
        uploadConsent: true,
      }),
    ).toEqual({
      kind: 'create-from-folder',
      result: {
        kind: 'created',
        brain: {
          host: 'cloud',
          server: 'https://cloud.example.com',
          brainId: '0195ca00-0000-7000-8000-0000000000a1',
        },
      },
    });
    expect(installed.host.asks).toEqual([
      {
        kind: 'create-brain-from-folder',
        params: {
          folder,
          name: 'Trip journal',
          workspaceId: 'org-acme',
          uploadConsent: true,
          waitMs: 20_000,
        },
      },
    ]);
  });
});

describe('starting a brain by a folder main was handed', () => {
  test('starts by that folder and stops waiting once the window opens the brain by its id', async () => {
    const installed = installWithStandIns();
    const window = installed.registry.open(1);
    const brainId = deviceBrainId();
    installed.main.startBrainByFolder(window, brainId, '/Users/someone/Notes');
    const byFolder = await installed.starts.nextStart();
    expect(byFolder.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'folder', folder: '/Users/someone/Notes' },
    });
    const byId = dispatch(installed, 1, { kind: 'open', waiterId: 'b', brainId });
    const joined = await installed.starts.nextStart();
    expect(installed.starts.left).toEqual([byFolder.request.waiterId]);
    joined.answer(readyReply('/Users/someone/Notes'));
    expect(await byId).toMatchObject({ result: { kind: 'ready' } });
  });

  test('records the server for that brain when ready names it, and for no brain when ready names another', async () => {
    const installed = installWithStandIns();
    const window = installed.registry.open(1);
    const brainId = deviceBrainId();
    const folder = '/Users/someone/Notes';
    installed.main.startBrainByFolder(window, brainId, folder);
    (await installed.starts.nextStart()).answer({ ...readyReply(folder), projectId: brainId });
    await settled();
    expect(installed.main.localBrainServer({ host: 'device', brainId })).toMatchObject({ folder });

    const otherWindow = installed.registry.open(2);
    const handed = deviceBrainId();
    const other = deviceBrainId();
    installed.main.startBrainByFolder(otherWindow, handed, '/Users/someone/Other');
    (await installed.starts.nextStart()).answer({
      ...readyReply('/Users/someone/Other'),
      projectId: other,
    });
    await settled();
    expect(installed.main.localBrainServer({ host: 'device', brainId: handed })).toBeNull();
    expect(installed.main.localBrainServer({ host: 'device', brainId: other })).toBeNull();
  });

  test('stops waiting when the window closes before it opens the brain', async () => {
    const installed = installWithStandIns();
    const window = installed.registry.open(1);
    installed.main.startBrainByFolder(window, deviceBrainId(), '/Users/someone/Notes');
    const byFolder = await installed.starts.nextStart();
    installed.registry.close(window);
    expect(installed.starts.left).toEqual([byFolder.request.waiterId]);
  });
});

describe('creating a brain', () => {
  test('creates the folder, starts it by folder, furnishes it once ready, and answers with the new id', async () => {
    const brainId = deviceBrainId();
    const folder = '/Users/someone/Documents/Recipes';
    const furnished: string[] = [];
    const installed = installWithStandIns({
      lookupFolderOwner: async () => ({
        kind: 'local-brain',
        projectId: brainId,
        folder,
        asked: folder,
      }),
      newBrainFolders: {
        prepareFolder: async () => ({ kind: 'prepared', folder }),
        furnishNewBrain: async (furnishedFolder) => {
          furnished.push(furnishedFolder);
        },
      },
    });
    installed.registry.open(1);
    const created = dispatch(installed, 1, { kind: 'create', waiterId: 'c', ...CREATE });
    const start = await installed.starts.nextStart();
    expect(start.request).toMatchObject({
      mode: 'start-or-reuse',
      target: { kind: 'folder', folder },
    });
    expect(furnished).toEqual([]);
    start.answer({ ...readyReply(folder, 52000), projectId: brainId });
    expect(await created).toEqual({
      kind: 'create',
      result: { kind: 'ready', origin: 'http://127.0.0.1:52000', brainId },
    });
    expect(furnished).toEqual([folder]);
    expect(openEvents(installed)).toEqual([]);
  });

  test("a person's Cancel during a create stops the new brain's start, and nothing is furnished", async () => {
    const folder = '/Users/someone/Documents/Recipes';
    const furnished: string[] = [];
    const installed = installWithStandIns({
      newBrainFolders: {
        prepareFolder: async () => ({ kind: 'prepared', folder }),
        furnishNewBrain: async (furnishedFolder) => {
          furnished.push(furnishedFolder);
        },
      },
    });
    installed.registry.open(1);
    const created = dispatch(installed, 1, { kind: 'create', waiterId: 'c', ...CREATE });
    const start = await installed.starts.nextStart();
    await dispatch(installed, 1, { kind: 'cancel', waiterId: 'c' });
    expect(installed.starts.canceled).toEqual([start.request.waiterId]);
    expect(await created).toEqual({ kind: 'create', result: { kind: 'stopped-waiting' } });
    expect(furnished).toEqual([]);
  });

  test("a create the folder step refuses answers with today's reason and starts nothing", async () => {
    const installed = installWithStandIns({
      newBrainFolders: {
        prepareFolder: async () => ({
          kind: 'refused',
          reason: 'target-not-empty',
          message: 'Target folder is not empty',
        }),
        furnishNewBrain: async () => undefined,
      },
    });
    installed.registry.open(1);
    expect(await dispatch(installed, 1, { kind: 'create', waiterId: 'c', ...CREATE })).toEqual({
      kind: 'create',
      result: {
        kind: 'create-failed',
        reason: 'target-not-empty',
        message: 'Target folder is not empty',
      },
    });
    expect(installed.starts.requests).toEqual([]);
  });

  test('a page that stops waiting does not stop the new brain from being furnished', async () => {
    const brainId = deviceBrainId();
    const folder = '/Users/someone/Documents/Recipes';
    const furnished: string[] = [];
    const installed = installWithStandIns({
      lookupFolderOwner: async () => ({
        kind: 'local-brain',
        projectId: brainId,
        folder,
        asked: folder,
      }),
      newBrainFolders: {
        prepareFolder: async () => ({ kind: 'prepared', folder }),
        furnishNewBrain: async (furnishedFolder) => {
          furnished.push(furnishedFolder);
        },
      },
    });
    installed.registry.open(1);
    const created = dispatch(installed, 1, { kind: 'create', waiterId: 'c', ...CREATE });
    const start = await installed.starts.nextStart();
    installed.registry.close(1);
    expect(installed.starts.left).not.toContain(start.request.waiterId);
    start.answer({ ...readyReply(folder), projectId: brainId });
    expect(await created).toMatchObject({ result: { kind: 'stopped-waiting' } });
    expect(furnished).toEqual([folder]);
  });
});

describe("revealing a brain's folder by its id", () => {
  test('reveals the folder the background process records for that id', async () => {
    const revealed: string[] = [];
    const brainId = deviceBrainId();
    const installed = installWithStandIns({
      revealFolder: (folder) => {
        revealed.push(folder);
        return true;
      },
    });
    installed.registry.open(1);
    installed.starts.answerLocate(brainId, { kind: 'folder', folder: '/Users/someone/Notes' });
    expect(await dispatch(installed, 1, { kind: 'reveal-folder', brainId })).toEqual({
      kind: 'reveal-folder',
      result: 'revealed',
    });
    expect(revealed).toEqual(['/Users/someone/Notes']);
  });

  test('answers not found for an id with no folder, or a folder that is gone', async () => {
    const brainId = deviceBrainId();
    const installed = installWithStandIns({ revealFolder: () => false });
    installed.registry.open(1);
    expect(await dispatch(installed, 1, { kind: 'reveal-folder', brainId })).toEqual({
      kind: 'reveal-folder',
      result: 'not-found',
    });
    installed.starts.answerLocate(brainId, { kind: 'folder', folder: '/Users/someone/Gone' });
    expect(await dispatch(installed, 1, { kind: 'reveal-folder', brainId })).toEqual({
      kind: 'reveal-folder',
      result: 'not-found',
    });
  });

  test('takes no path from the page', async () => {
    const installed = installWithStandIns();
    installed.registry.open(1);
    await expect(
      dispatch(installed, 1, {
        kind: 'reveal-folder',
        brainId: deviceBrainId(),
        folder: '/etc',
      }),
    ).rejects.toThrow();
  });
});

describe('restarting the server of the brain a window shows', () => {
  test('restarts the brain the window shows when the page names no folder, and nothing for a window on no local brain', async () => {
    const installed = installWithStandIns();
    const window = installed.registry.open(1);
    const onHome = installed.registry.open(2);
    const brainId = deviceBrainId();
    installed.ipc.invoke('ok:shell-window:dispatch', installed.registry.eventFrom(1), {
      kind: 'report',
      view: { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' },
      toasts: null,
    });
    installed.ipc.invoke('ok:shell-window:dispatch', installed.registry.eventFrom(2), {
      kind: 'report',
      view: { kind: 'home', place: { host: 'device' } },
      toasts: null,
    });
    expect(await installed.main.restartShownBrain(onHome)).toEqual({ ok: false, reason: 'other' });
    const restarting = installed.main.restartShownBrain(window);
    const restart = await installed.starts.nextStart();
    expect(restart.request).toMatchObject({
      mode: 'restart',
      target: { kind: 'id', projectId: brainId },
    });
    restart.answer({
      kind: 'failed',
      failure: { kind: 'older-server-stopping', message: 'stopping', holderPid: 300 },
    });
    expect(await restarting).toEqual({ ok: false, reason: 'still-stopping' });
  });

  test("restarts by id only when the page names the shown brain's folder", async () => {
    const installed = installWithStandIns();
    const window = installed.registry.open(1);
    const brainId = deviceBrainId();
    const folder = resolve('/Users/someone/Notes');
    installed.ipc.invoke('ok:shell-window:dispatch', installed.registry.eventFrom(1), {
      kind: 'report',
      view: { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' },
      toasts: null,
    });
    const opened = dispatch(installed, 1, { kind: 'open', waiterId: 'w1', brainId });
    (await installed.starts.nextStart()).answer(readyReply(folder));
    await opened;
    expect(await installed.main.restartShownBrain(window, '/Users/someone/Other')).toEqual({
      ok: false,
      reason: 'other',
    });
    const restarting = installed.main.restartShownBrain(window, folder);
    const restart = await installed.starts.nextStart();
    expect(restart.request).toMatchObject({
      mode: 'restart',
      target: { kind: 'id', projectId: brainId },
    });
    restart.answer(readyReply(folder, 53000));
    expect(await restarting).toEqual({ ok: true });
  });
});

describe('deleting a brain on this computer', () => {
  function show(installed: InstalledStandIns, window: number, view: unknown) {
    installed.ipc.invoke('ok:shell-window:dispatch', installed.registry.eventFrom(window), {
      kind: 'report',
      view,
      toasts: null,
    });
  }

  function recordsOf(brainId: DeviceBrainId, other: DeviceBrainId) {
    let state = emptyState();
    for (const brain of [brainId, other])
      state = recordRecentBrain(state, {
        brain: { host: 'device', brainId: brain },
        name: brain,
        openedAt: '2026-11-30T00:00:00.000Z',
      });
    return {
      forgetBrain: (brain: DeviceBrainIdentity) => {
        state = forgetBrainRecords(state, brain);
      },
      recent: () => state.recentBrains.map((entry) => entry.brain),
    };
  }

  test('relays the window’s choice for the brain it shows, and forgets the brain in the app’s records once it is deleted', async () => {
    const brainId = deviceBrainId();
    const other = deviceBrainId();
    const records = recordsOf(brainId, other);
    const installed = installWithStandIns({ forgetBrain: records.forgetBrain });
    installed.registry.open(1);
    show(installed, 1, { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' });
    installed.host.answerDeletes(async () => ({
      kind: 'deleted',
      folder: { path: '/notes', outcome: 'moved_to_trash' },
    }));

    expect(
      await dispatch(installed, 1, { kind: 'delete', brainId, moveFolderToTrash: true }),
    ).toEqual({
      kind: 'delete',
      result: { kind: 'deleted', folder: { path: '/notes', outcome: 'moved_to_trash' } },
    });
    expect(installed.host.deletes).toEqual([{ brainId, moveFolderToTrash: true }]);
    expect(records.recent()).toEqual([{ host: 'device', brainId: other }]);
  });

  test('passes a refusal through to the window and keeps the brain in the app’s records', async () => {
    const brainId = deviceBrainId();
    const records = recordsOf(brainId, deviceBrainId());
    const installed = installWithStandIns({ forgetBrain: records.forgetBrain });
    installed.registry.open(1);
    show(installed, 1, { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' });
    const refusal = {
      reason: 'not-stopped',
      cause: 'git-operation',
      message: 'A git operation is in progress in its folder.',
    };
    installed.host.answerDeletes(async () => ({ kind: 'refused', refusal }));

    expect(
      await dispatch(installed, 1, { kind: 'delete', brainId, moveFolderToTrash: false }),
    ).toEqual({
      kind: 'delete',
      result: { kind: 'refused', refusal },
    });
    expect(records.recent()).toHaveLength(2);
  });

  test('answers error when the background process gives no answer or one this app cannot read, and keeps the brain', async () => {
    const brainId = deviceBrainId();
    const records = recordsOf(brainId, deviceBrainId());
    const installed = installWithStandIns({ forgetBrain: records.forgetBrain });
    installed.registry.open(1);
    show(installed, 1, { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' });

    installed.host.answerDeletes(async () => {
      throw new Error('Control socket closed.');
    });
    expect(
      await dispatch(installed, 1, { kind: 'delete', brainId, moveFolderToTrash: true }),
    ).toEqual({
      kind: 'delete',
      result: { kind: 'error', message: 'Control socket closed.' },
    });
    installed.host.answerDeletes(async () => ({ kind: 'deleted', folder: 'gone' }));
    expect(
      await dispatch(installed, 1, { kind: 'delete', brainId, moveFolderToTrash: true }),
    ).toEqual({
      kind: 'delete',
      result: { kind: 'error', message: expect.any(String) },
    });
    expect(records.recent()).toHaveLength(2);
  });

  test('refuses as busy, and asks the background process nothing, while the brain is moving to the Cloud', async () => {
    const brainId = deviceBrainId();
    const installed = installWithStandIns({ movingToCloud: (moving) => moving === brainId });
    installed.registry.open(1);
    show(installed, 1, { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' });

    expect(
      await dispatch(installed, 1, { kind: 'delete', brainId, moveFolderToTrash: false }),
    ).toEqual({
      kind: 'delete',
      result: { kind: 'refused', refusal: { reason: 'busy', message: expect.any(String) } },
    });
    expect(installed.host.deletes).toEqual([]);
  });

  test('takes a delete only from a window that shows that brain', async () => {
    const brainId = deviceBrainId();
    const installed = installWithStandIns();
    installed.registry.open(1);
    installed.registry.open(2);
    show(installed, 1, {
      kind: 'brain',
      brain: { host: 'device', brainId: deviceBrainId() },
      name: 'Other',
    });
    show(installed, 2, { kind: 'home', place: { host: 'device' } });
    installed.host.answerDeletes(async () => ({
      kind: 'deleted',
      folder: { path: '/notes', outcome: 'kept' },
    }));

    for (const window of [1, 2])
      await expect(
        dispatch(installed, window, { kind: 'delete', brainId, moveFolderToTrash: false }),
      ).rejects.toThrow();
    expect(installed.host.deletes).toEqual([]);
  });
});
