import { randomUUID } from 'node:crypto';
import { backgroundStateOf } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainRef,
  type DeviceBrainId,
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { LocalEndpointRead, ShellWindowResult } from '@inkeep/openknowledge-core/shell-bridge';
import { describe, expect, test } from 'vitest';
import type { LocalEndpointRead as HostEndpointRead } from '../background/client/host-client.ts';
import type { ShellWindowMain } from './install.ts';
import {
  createRegistryStandIn,
  type InstalledStandIns,
  installWithStandIns,
  readyReply,
} from './shell-window-main.test-helper.ts';
import { createShellWindowStates } from './window-states.ts';

function deviceBrainId(): DeviceBrainId {
  const brainId = parseDeviceBrainId(randomUUID());
  if (brainId === undefined) throw new Error('a fresh UUID is a brain id');
  return brainId;
}

const cloudServer = parseCloudServer('https://cloud.example.test');
if (cloudServer === undefined) throw new Error('an https origin is a Cloud server');

function cloudBrain(): Extract<BrainRef, { readonly host: 'cloud' }> {
  const brainId = parseCloudBrainId(randomUUID());
  if (brainId === undefined) throw new Error('a fresh UUID is a brain id');
  return {
    host: 'cloud',
    account: { server: cloudServer, accountId: 'acct-1' },
    workspaceId: 'wsp-1',
    brainId,
  };
}

function report(brain: BrainRef) {
  return { kind: 'report', view: { kind: 'brain', brain, name: 'Notes' }, toasts: null } as const;
}

const ENDPOINT: Extract<HostEndpointRead, { readonly state: 'available' }> = {
  state: 'available',
  endpoint: {
    origin: 'https://127.0.0.1:47613',
    capability: 'a'.repeat(43),
    fingerprint256: Array.from({ length: 32 }, () => 'AB').join(':'),
    offersStartAtLogin: true,
  },
};

async function settled(): Promise<void> {
  await new Promise<void>((resolve) => setImmediate(resolve));
}

describe("a shell window's report", () => {
  test("a window's report is applied before main handles the next message from that window", () => {
    const { main, registry, ipc } = installWithStandIns();
    const window = registry.open(7);
    const brainId = deviceBrainId();
    const event = registry.eventFrom(7);
    const answered = ipc.invoke(
      'ok:shell-window:dispatch',
      event,
      report({ host: 'device', brainId }),
    );
    expect(main.states.window(window)?.view).toMatchObject({ kind: 'brain', brain: { brainId } });
    expect(main.shownBrainFolder(window)).toEqual({
      brain: { host: 'device', brainId },
      folder: null,
    });
    expect(answered).toEqual({ kind: 'report', result: null } satisfies ShellWindowResult);
  });

  test("a window's report keeps the number of the last link it settled and the page that sent it", () => {
    const { main, registry, ipc } = installWithStandIns();
    const window = registry.open(7);

    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(7), {
      ...report({ host: 'device', brainId: deviceBrainId() }),
      settled: 3,
      page: 'page-after-reload',
    });

    expect(main.states.window(window)).toMatchObject({ settled: 3, page: 'page-after-reload' });
  });

  test('a page that is not a registered window is refused, and its report changes nothing', () => {
    const { main, registry, ipc } = installWithStandIns();
    registry.open(1);
    expect(() =>
      ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(2), report(cloudBrain())),
    ).toThrow(/registered window/);
    expect(main.states.windows()).toEqual([]);
  });

  test('a report that does not match the schema is refused', () => {
    const { main, registry, ipc } = installWithStandIns();
    registry.open(1);
    expect(() =>
      ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), {
        kind: 'report',
        view: { kind: 'brain', brain: { host: 'elsewhere', brainId: 'local' }, name: null },
        toasts: null,
      }),
    ).toThrow();
    expect(main.states.windows()).toEqual([]);
  });

  test("the brain a window shows now comes with its folder from that brain's last start", async () => {
    const { main, registry, ipc, starts } = installWithStandIns();
    const window = registry.open(1);
    const brainId = deviceBrainId();
    ipc.invoke(
      'ok:shell-window:dispatch',
      registry.eventFrom(1),
      report({ host: 'device', brainId }),
    );
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
      kind: 'open',
      waiterId: 'w1',
      brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    await opened;
    expect(main.shownBrainFolder(window)).toEqual({
      brain: { host: 'device', brainId },
      folder: '/Users/someone/Notes',
    });
    expect(main.terminalRoot(window)).toEqual({
      kind: 'brain-folder',
      folder: '/Users/someone/Notes',
    });
  });
});

describe('where a shell window opens a terminal', () => {
  const workspaceHome = {
    host: 'cloud',
    account: { server: cloudServer, accountId: 'acct-1' },
    workspaceId: 'wsp-1',
  } as const;
  const views = {
    thisMacHome: { kind: 'home', place: { host: 'device' } },
    workspaceHome: { kind: 'home', place: workspaceHome, name: 'Acme' },
    signedOutCloudBrain: {
      kind: 'signed-out-cloud-brain',
      brain: { host: 'cloud', server: cloudServer, brainId: cloudBrain().brainId },
    },
  } as const;

  function terminalRootShowing(
    { main, registry, ipc }: InstalledStandIns,
    view: (typeof views)[keyof typeof views],
  ) {
    const window = registry.open(1);
    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), {
      kind: 'report',
      view,
      toasts: null,
    });
    expect(main.states.window(window)?.view).toEqual(view);
    return main.terminalRoot(window);
  }

  test("This Mac's Home and a workspace's Home open terminals in the home directory", () => {
    for (const view of [views.thisMacHome, views.workspaceHome]) {
      expect(terminalRootShowing(installWithStandIns(), view)).toEqual({
        kind: 'home',
        folder: '/Users/someone',
      });
    }
  });

  test('Home has no terminal where a terminal cannot run', () => {
    for (const view of [views.thisMacHome, views.workspaceHome]) {
      const installed = installWithStandIns({ terminalAvailable: () => false });
      expect(terminalRootShowing(installed, view)).toBeNull();
    }
  });

  test('a window showing neither a brain nor Home has no terminal', () => {
    expect(terminalRootShowing(installWithStandIns(), views.signedOutCloudBrain)).toBeNull();
  });
});

describe("the background process's report of open brains", () => {
  test('lists a local brain once its start has replied, a Cloud brain at once, most recently focused first', async () => {
    const { registry, ipc, starts, host } = installWithStandIns();
    registry.open(1);
    registry.open(2);
    const brainId = deviceBrainId();
    const cloud = cloudBrain();
    ipc.invoke(
      'ok:shell-window:dispatch',
      registry.eventFrom(1),
      report({ host: 'device', brainId }),
    );
    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(2), report(cloud));
    expect(host.reports.at(-1)).toEqual([
      { kind: 'cloud', origin: 'https://cloud.example.test', brainId: cloud.brainId },
    ]);
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
      kind: 'open',
      waiterId: 'w1',
      brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    await opened;
    registry.focus(2);
    expect(host.reports.at(-1)).toEqual([
      { kind: 'cloud', origin: 'https://cloud.example.test', brainId: cloud.brainId },
      { kind: 'local', path: '/Users/someone/Notes' },
    ]);
    const sent = host.reports.length;
    ipc.invoke(
      'ok:shell-window:dispatch',
      registry.eventFrom(1),
      report({ host: 'device', brainId }),
    );
    expect(host.reports).toHaveLength(sent);
    registry.close(2);
    expect(host.reports.at(-1)).toEqual([{ kind: 'local', path: '/Users/someone/Notes' }]);
  });
});

describe("main's keepalive", () => {
  test('opens when a window shows a started local brain and closes when the last window stops', async () => {
    const { registry, ipc, starts, keepalives } = installWithStandIns();
    registry.open(1);
    registry.open(2);
    const brainId = deviceBrainId();
    for (const id of [1, 2])
      ipc.invoke(
        'ok:shell-window:dispatch',
        registry.eventFrom(id),
        report({ host: 'device', brainId }),
      );
    expect(keepalives).toEqual([]);
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
      kind: 'open',
      waiterId: 'w1',
      brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    await opened;
    expect(keepalives).toEqual([
      { lockDir: '/Users/someone/Notes/.openknowledge/local', closed: false },
    ]);
    registry.close(1);
    expect(keepalives[0]?.closed).toBe(false);
    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(2), report(cloudBrain()));
    expect(keepalives).toEqual([
      { lockDir: '/Users/someone/Notes/.openknowledge/local', closed: true },
    ]);
  });

  test('stays open while a shell window still shows the brain after another holder of it lets go', async () => {
    const presented = createShellWindowStates();
    const { registry, ipc, starts, keepalives } = installWithStandIns({ presentations: presented });
    registry.open(1);
    const brainId = deviceBrainId();
    ipc.invoke(
      'ok:shell-window:dispatch',
      registry.eventFrom(1),
      report({ host: 'device', brainId }),
    );
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
      kind: 'open',
      waiterId: 'w1',
      brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    await opened;
    const holder = createRegistryStandIn().open(9);
    presented.report(holder, {
      view: { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' },
      toasts: null,
    });
    presented.closed(holder);
    expect(keepalives).toEqual([
      { lockDir: '/Users/someone/Notes/.openknowledge/local', closed: false },
    ]);
    registry.close(1);
    expect(keepalives).toEqual([
      { lockDir: '/Users/someone/Notes/.openknowledge/local', closed: true },
    ]);
  });
});

describe('starting a local brain that no window opened', () => {
  function presentedBrain() {
    const presented = createShellWindowStates();
    const installed = installWithStandIns({ presentations: presented });
    const brain = { host: 'device', brainId: deviceBrainId() } as const;
    const presentation = createRegistryStandIn().open(9);
    presented.report(presentation, { view: { kind: 'brain', brain, name: 'Notes' }, toasts: null });
    const brainStarts = () =>
      installed.starts.requests.filter(
        (request) =>
          request.mode === 'start-or-reuse' &&
          request.target.kind === 'id' &&
          request.target.projectId === brain.brainId,
      ).length;
    return {
      ...installed,
      brain,
      brainStarts,
      endPresentation: () => presented.closed(presentation),
    };
  }

  test('asks the background host for a brain a presentation shows and no shell window shows', async () => {
    const { main, brain, brainStarts } = presentedBrain();

    main.ensureLocalBrainServer(brain);
    await settled();

    expect(brainStarts()).toBe(1);
  });

  test('leaves a brain a shell window shows to that window, as during Move to Cloud', async () => {
    const { main, registry, ipc, brain, brainStarts } = presentedBrain();
    registry.open(1);
    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), report(brain));

    main.ensureLocalBrainServer(brain);
    await settled();

    expect(brainStarts()).toBe(0);
  });

  test('does not start a brain once its last presentation has closed', async () => {
    const { main, brain, brainStarts, endPresentation } = presentedBrain();
    endPresentation();

    main.ensureLocalBrainServer(brain);
    await settled();

    expect(brainStarts()).toBe(0);
  });
});

describe("the local endpoint's value", () => {
  test('is read when the background process runs, reaches the pin before any window is told, and reaches windows without the fingerprint', async () => {
    const registry = createRegistryStandIn();
    const deliveredAtPush: unknown[] = [];
    let installed: ShellWindowMain | undefined;
    const send: typeof registry.send = (id, channel, payload) => {
      if (channel === 'ok:shell-window:local-endpoint')
        deliveredAtPush.push(installed?.deliveredCertificate());
      return registry.send(id, channel, payload);
    };
    const { main, host } = installWithStandIns({ registry: { ...registry, send } }, 'connecting');
    installed = main;
    registry.open(1);
    registry.open(2);
    host.answerEndpoint(ENDPOINT);
    expect(main.deliveredCertificate()).toBeNull();
    host.setStatus('running');
    await settled();
    const fingerprint = { fingerprint256: ENDPOINT.endpoint.fingerprint256 };
    expect(deliveredAtPush).toEqual([fingerprint, fingerprint]);
    const pushes = registry.sent.filter(
      (sent) => sent.channel === 'ok:shell-window:local-endpoint',
    );
    expect(pushes.map((sent) => sent.window)).toEqual([1, 2]);
    for (const sent of pushes)
      expect(sent.payload).toStrictEqual({
        state: 'available',
        endpoint: {
          origin: ENDPOINT.endpoint.origin,
          capability: ENDPOINT.endpoint.capability,
          offersStartAtLogin: ENDPOINT.endpoint.offersStartAtLogin,
        },
      } satisfies LocalEndpointRead);
  });

  test("main's own source holds the endpoint with the pin's fingerprint while it is available, and tells its listeners after the windows are told", async () => {
    const registry = createRegistryStandIn();
    const order: string[] = [];
    const send: typeof registry.send = (id, channel, payload) => {
      if (channel === 'ok:shell-window:local-endpoint') order.push(`window ${id}`);
      return registry.send(id, channel, payload);
    };
    const { main, host } = installWithStandIns({ registry: { ...registry, send } }, 'connecting');
    registry.open(1);
    const stopListening = main.mainEndpoint.subscribe(() => order.push('main'));
    expect(main.mainEndpoint.current()).toBeNull();

    host.answerEndpoint(ENDPOINT);
    host.setStatus('running');
    await settled();
    expect(main.mainEndpoint.current()).toEqual({
      origin: ENDPOINT.endpoint.origin,
      capability: ENDPOINT.endpoint.capability,
      fingerprint256: ENDPOINT.endpoint.fingerprint256,
    });
    expect(order).toEqual(['window 1', 'main']);

    host.setStatus('could-not-start');
    await settled();
    expect(main.mainEndpoint.current()).toBeNull();
    expect(order).toEqual(['window 1', 'main', 'window 1', 'main']);

    stopListening();
    host.setStatus('running');
    await settled();
    expect(order).toEqual(['window 1', 'main', 'window 1', 'main', 'window 1']);
  });

  test('a page that reads it gets the value main holds, and none yet whenever the background process stops running', async () => {
    const { registry, ipc, host } = installWithStandIns({}, 'connecting');
    registry.open(1);
    const read = () =>
      ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), { kind: 'local-endpoint' });
    expect(read()).toEqual({ kind: 'local-endpoint', result: { state: 'none-yet' } });
    host.answerEndpoint(ENDPOINT);
    host.setStatus('running');
    await settled();
    expect(read()).toMatchObject({ kind: 'local-endpoint', result: { state: 'available' } });
    host.setStatus('could-not-start');
    await settled();
    expect(read()).toEqual({ kind: 'local-endpoint', result: { state: 'none-yet' } });
    expect(registry.sent.at(-1)).toMatchObject({
      channel: 'ok:shell-window:local-endpoint',
      payload: { state: 'none-yet' },
    });
  });

  test('a read answered after the background process stopped again is dropped', async () => {
    const { main, host } = installWithStandIns({}, 'connecting');
    const read = Promise.withResolvers<HostEndpointRead>();
    host.localEndpoint = () => read.promise;
    host.setStatus('running');
    host.setStatus('could-not-start');
    read.resolve(ENDPOINT);
    await settled();
    expect(main.deliveredCertificate()).toBeNull();
    expect(main.statusForWindows()).toBe('could-not-start');
  });

  test('an endpoint that cannot be used reads as the background process needing the person', async () => {
    const { main, host } = installWithStandIns({}, 'connecting');
    const heard: string[] = [];
    main.onStatusForWindows((status) => heard.push(status));
    host.answerEndpoint({ state: 'unavailable' });
    host.setStatus('running');
    await settled();
    expect(main.statusForWindows()).toBe('shutdown-unconfirmed');
    expect(heard.at(-1)).toBe('shutdown-unconfirmed');
    host.answerEndpoint(ENDPOINT);
    host.setStatus('could-not-start');
    expect(heard.at(-1)).toBe('could-not-start');
    host.setStatus('running');
    await settled();
    expect(main.statusForWindows()).toBe('running');
    expect(heard.at(-1)).toBe('running');
  });
});

describe("the background process's state as a waiting caller reads it", () => {
  test("starting is only main's own launch in flight; running is running; anything else needs the person", () => {
    expect(backgroundStateOf('connecting')).toBe('starting');
    expect(backgroundStateOf('running')).toBe('running');
    for (const status of [
      'could-not-start',
      'newer-host',
      'unverified',
      'shutdown-unconfirmed',
    ] as const)
      expect(backgroundStateOf(status)).toBe('needs-you');
  });
});

describe('only main windows count as showing a brain', () => {
  test("a note window's report is answered and does not make its brain shown", async () => {
    const { main, registry, ipc, host, starts, keepalives } = installWithStandIns();
    registry.open(1);
    registry.open(2, 'note');
    const brainId = deviceBrainId();
    const heard: unknown[] = [];
    main.states.onBrainShown((change) => heard.push(change));
    expect(
      ipc.invoke(
        'ok:shell-window:dispatch',
        registry.eventFrom(2),
        report({ host: 'device', brainId }),
      ),
    ).toEqual({ kind: 'report', result: null });
    expect(main.states.showing({ host: 'device', brainId })).toEqual([]);
    expect(main.states.windows().map((state) => state.window)).toEqual([]);
    expect(heard).toEqual([]);
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(2), {
      kind: 'open',
      waiterId: 'note-open',
      brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    expect(await opened).toMatchObject({ kind: 'open', result: { kind: 'ready' } });
    expect(host.reports).toEqual([]);
    expect(keepalives).toEqual([]);
  });

  test('a brain stops being shown when the last main window showing it leaves, though a note window of that brain stays open', () => {
    const { main, registry, ipc } = installWithStandIns();
    registry.open(1);
    registry.open(2);
    registry.open(3, 'note');
    const brain = { host: 'device', brainId: deviceBrainId() } as const;
    const heard: unknown[] = [];
    main.states.onBrainShown((change) => heard.push(change));
    for (const window of [1, 2, 3])
      ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(window), report(brain));
    ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), {
      kind: 'report',
      view: { kind: 'home', place: { host: 'device' } },
      toasts: null,
    });
    expect(heard).toEqual([{ brain, shown: true }]);
    registry.close(2);
    expect(heard).toEqual([
      { brain, shown: true },
      { brain, shown: false },
    ]);
    expect(main.states.showing(brain)).toEqual([]);
  });
});

describe("a brain's folder and server, read by brain", () => {
  test("a local brain's folder and server come from its last start, and are null before any", async () => {
    const { main, registry, ipc, starts } = installWithStandIns();
    registry.open(1);
    const brain = { host: 'device', brainId: deviceBrainId() } as const;
    expect(main.brainFolder(brain)).toBeNull();
    expect(main.localBrainServer(brain)).toBeNull();
    const open = async (waiterId: string, port: number) => {
      const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
        kind: 'open',
        waiterId,
        brainId: brain.brainId,
      });
      (await starts.nextStart()).answer(readyReply('/Users/someone/Notes', port));
      await opened;
    };
    await open('w1', 51234);
    expect(main.brainFolder(brain)).toBe('/Users/someone/Notes');
    expect(main.localBrainServer(brain)).toEqual({
      origin: 'http://127.0.0.1:51234',
      folder: '/Users/someone/Notes',
    });
    await open('w2', 51240);
    expect(main.localBrainServer(brain)).toEqual({
      origin: 'http://127.0.0.1:51240',
      folder: '/Users/someone/Notes',
    });
  });

  test("locating a local brain's folder asks the background process, and falls back to the last start when it cannot be reached", async () => {
    const { main, registry, ipc, starts } = installWithStandIns();
    registry.open(1);
    const brain = { host: 'device', brainId: deviceBrainId() } as const;
    expect(await main.locateBrainFolder(brain)).toBeNull();
    starts.answerLocate(brain.brainId, { kind: 'folder', folder: '/Users/someone/Recorded' });
    expect(await main.locateBrainFolder(brain)).toBe('/Users/someone/Recorded');
    const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
      kind: 'open',
      waiterId: 'w1',
      brainId: brain.brainId,
    });
    (await starts.nextStart()).answer(readyReply('/Users/someone/Notes'));
    await opened;
    starts.answerLocate(brain.brainId, {
      kind: 'failed',
      failure: {
        kind: 'background-unavailable',
        status: 'could-not-start',
        message: 'not running',
      },
    });
    expect(await main.locateBrainFolder(brain)).toBe('/Users/someone/Notes');
  });
});
