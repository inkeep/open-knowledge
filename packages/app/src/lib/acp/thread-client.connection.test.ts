import {
  parseThreadClientFrame,
  type ThreadClientFrame,
  type ThreadInfo,
  type ThreadServerFrame,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { _resetAppliedWindowView, noteAppliedReport } from '@/lib/applied-window-report';
import { AGENT_CHAT_OPEN_BREADCRUMB, chatOpenTimings } from './chat-open-timing';
import { RECONNECT_MAX_MS } from './thread-channel-machine';
import {
  AgentThreadClient,
  getAgentThreadClient,
  type PromptReceipt,
  ThreadAttachmentsUnavailableError,
  ThreadChannelUnavailableError,
  ThreadCreateError,
  ThreadResumeError,
} from './thread-client';

class FakeSocket {
  static OPEN = 1;
  static sockets: FakeSocket[] = [];
  readonly url: string;
  readyState = 0;
  readonly sent: ThreadClientFrame[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeSocket.sockets.push(this);
  }
  send(raw: string): void {
    const frame = parseThreadClientFrame(raw);
    if (frame !== null) this.sent.push(frame);
  }
  close(): void {
    this.readyState = 3;
  }
  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }
  drop(code = 1006): void {
    this.readyState = 3;
    this.onclose?.({ code });
  }
  receive(frame: ThreadServerFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
}

const clients: AgentThreadClient[] = [];

function newClient(): AgentThreadClient {
  const client = new AgentThreadClient();
  clients.push(client);
  return client;
}

afterEach(() => {
  for (const client of clients.splice(0)) client.setUrl(null);
  FakeSocket.sockets = [];
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const info: ThreadInfo = {
  threadId: 't1',
  agent: { id: 'echo', name: 'Echo', source: 'custom' },
  title: 'Chat',
  status: 'auth_required',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  modes: null,
  configOptions: null,
};

function latestSocket(): FakeSocket {
  const socket = FakeSocket.sockets.at(-1);
  if (socket === undefined) throw new Error('no socket was opened');
  return socket;
}

function connectedClient(capabilities?: {
  sendAcknowledgements?: true;
  maxFrameBytes?: number;
  submissionScope?: string;
  repeatRefusedAfterDelete?: true;
  earlyStart?: true;
}) {
  vi.stubGlobal('WebSocket', FakeSocket);
  const client = newClient();
  client.setUrl('ws://project-a/collab/thread');
  const socket = latestSocket();
  socket.open();
  socket.receive({
    op: 'threads',
    threads: [info],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
  });
  return { client, socket };
}

const RECONNECT_WAIT_STEP_MS = 100;
const RECONNECT_WAIT_LIMIT_MS = RECONNECT_MAX_MS + RECONNECT_WAIT_STEP_MS;

async function msUntilNextSocket(): Promise<number> {
  const before = FakeSocket.sockets.length;
  for (
    let waited = RECONNECT_WAIT_STEP_MS;
    waited <= RECONNECT_WAIT_LIMIT_MS;
    waited += RECONNECT_WAIT_STEP_MS
  ) {
    await vi.advanceTimersByTimeAsync(RECONNECT_WAIT_STEP_MS);
    if (FakeSocket.sockets.length > before) return waited;
  }
  throw new Error(`no reconnect within ${RECONNECT_WAIT_LIMIT_MS}ms`);
}

async function flush(): Promise<void> {
  for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
}

type Outcome =
  | { kind: 'pending' }
  | { kind: 'resolved'; value: unknown }
  | { kind: 'rejected'; error: unknown };

function track(promise: Promise<unknown>): () => Outcome {
  let outcome: Outcome = { kind: 'pending' };
  promise.then(
    (value) => {
      outcome = { kind: 'resolved', value };
    },
    (error: unknown) => {
      outcome = { kind: 'rejected', error };
    },
  );
  return () => outcome;
}

const WAITING_REQUESTS = [
  [
    'a new chat',
    (client: AgentThreadClient) => client.createThread({ agent: { source: 'custom', id: 'echo' } }),
    'create',
  ],
  ['a resume', (client: AgentThreadClient) => client.resumeThread('t1'), 'resume'],
  ['a retry', (client: AgentThreadClient) => client.retryThread('t1'), 'retry'],
  [
    'a sign-in',
    (client: AgentThreadClient) => client.authenticateThread('t1', 'device'),
    'authenticate',
  ],
  [
    'a sign-in terminal launch',
    (client: AgentThreadClient) => client.terminalAuthLaunch('t1', 'device'),
    'terminal_auth_launch',
  ],
] as const;

describe('a new chat whose connection drops before the answer, on a host that answers a repeated create with the first chat', () => {
  const ANSWERS_REPEATS = {
    submissionScope: 'host-instance-a',
    repeatRefusedAfterDelete: true,
  } as const;

  function newChat(
    client: AgentThreadClient,
    options?: { stillWanted?: () => boolean; repeatSignal?: AbortSignal; clickedAt?: number },
  ): Promise<ThreadInfo> {
    return client.createThread(
      { agent: { source: 'custom', id: 'echo' }, prompt: 'summarize the notes' },
      undefined,
      options,
    );
  }

  function createFrames(socket: FakeSocket): Extract<ThreadClientFrame, { op: 'create' }>[] {
    return socket.sent.filter(
      (frame): frame is Extract<ThreadClientFrame, { op: 'create' }> => frame.op === 'create',
    );
  }

  type HostCapabilities = {
    sendAcknowledgements?: true;
    submissionScope?: string;
    repeatRefusedAfterDelete?: true;
    maxFrameBytes?: number;
  };

  function hostReopens(socketsOpenedSoFar = 2): FakeSocket {
    expect(FakeSocket.sockets, 'sockets opened after the drop').toHaveLength(socketsOpenedSoFar);
    const socket = latestSocket();
    socket.open();
    return socket;
  }

  function rosterArrives(socket: FakeSocket, capabilities?: HostCapabilities): void {
    socket.receive({
      op: 'threads',
      threads: [info],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
    });
  }

  function hostComesBack(capabilities?: HostCapabilities, socketsOpenedSoFar = 2): FakeSocket {
    const socket = hostReopens(socketsOpenedSoFar);
    rosterArrives(socket, capabilities);
    return socket;
  }

  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

  function expectNamedADrop(settled: Outcome): void {
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
  }

  test('is sent again with the same submission id once the host is back, and resolves with the chat the host answers', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    const [first] = createFrames(socket);
    expect(first?.submissionId).toBeTypeOf('string');

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(createFrames(back)).toEqual([]);
    expect(outcome().kind).toBe('pending');
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    const again = createFrames(back);
    expect(again).toHaveLength(1);
    expect(again[0]?.reqId).not.toBe(first?.reqId);
    expect(again[0]).toEqual({ ...first, reqId: again[0]?.reqId });
    expect(again[0]?.prompt).toBe('summarize the notes');
    expect(outcome().kind).toBe('pending');
    back.receive({
      op: 'created',
      reqId: again[0]?.reqId ?? '',
      info: { ...info, threadId: 'made-once' },
    });
    await flush();
    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'made-once' } });
  });

  test('new chats carry different submission ids, also from two windows', async () => {
    const oneWindow = connectedClient(ANSWERS_REPEATS);
    const otherWindow = connectedClient(ANSWERS_REPEATS);
    track(newChat(oneWindow.client));
    track(newChat(oneWindow.client));
    track(newChat(otherWindow.client));
    await flush();

    const ids = [...createFrames(oneWindow.socket), ...createFrames(otherWindow.socket)].map(
      (frame) => frame.submissionId,
    );
    expect(ids).toHaveLength(3);
    for (const id of ids) expect(id).toMatch(UUID);
    expect(new Set(ids).size).toBe(3);
  });

  test('is not sent again when the host that comes back does not answer repeats, and is named a drop', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostComesBack();
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again when another host instance comes back in its place, and is named a drop', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostComesBack({ ...ANSWERS_REPEATS, submissionScope: 'host-instance-b' });
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent to another brain that the window moved to while it waited', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    client.setUrl('ws://project-b/collab/thread');
    const otherBrain = hostComesBack(ANSWERS_REPEATS, 3);
    await flush();

    expect(otherBrain.url).toBe('ws://project-b/collab/thread');
    expect(createFrames(otherBrain)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again once the launch is no longer wanted', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    let wanted = true;
    const outcome = track(newChat(client, { stillWanted: () => wanted }));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    wanted = false;
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('ends at once when the brain that started it is left before the new socket opens', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const brain = new AbortController();
    const outcome = track(newChat(client, { repeatSignal: brain.signal }));
    await flush();

    socket.drop();
    await flush();
    expect(latestSocket().readyState).toBe(0);
    expect(outcome().kind).toBe('pending');
    brain.abort();
    await flush();

    expectNamedADrop(outcome());
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toEqual([]);
  });

  test('is not sent again once the brain that started it was left', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const brain = new AbortController();
    const outcome = track(newChat(client, { repeatSignal: brain.signal }));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    brain.abort();
    await flush();
    expectNamedADrop(outcome());
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
  });

  const ACCOUNT = {
    server: parseCloudServer('https://cloud.example') ?? expect.unreachable('it parses'),
    accountId: 'account-1',
  } as const;
  const HOME_A = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-a' } as const;
  const HOME_B = { host: 'cloud', account: ACCOUNT, workspaceId: 'workspace-b' } as const;

  function homeClientWithADroppedCreate() {
    onTestFinished(_resetAppliedWindowView);
    vi.stubGlobal('WebSocket', FakeSocket);
    noteAppliedReport({ kind: 'home', place: HOME_A });
    const client = getAgentThreadClient(null);
    clients.push(client);
    client.setUrl('ws://home-a/collab/thread');
    const socket = latestSocket();
    socket.open();
    rosterArrives(socket, ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    return { socket, outcome };
  }

  test('is not sent again from the client of a Home that the window left while the host came back', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    noteAppliedReport({ kind: 'home', place: HOME_B });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is sent again from the client of a Home while the window shows the Settings of that same workspace', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    noteAppliedReport({ kind: 'other', place: HOME_A, settings: true });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toHaveLength(1);
    expect(outcome().kind).toBe('pending');
  });

  test('is not sent again from the client of a Home while the window shows the Settings of another workspace of the same account', async () => {
    const { socket, outcome } = homeClientWithADroppedCreate();
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    noteAppliedReport({ kind: 'other', place: HOME_B, settings: true });
    rosterArrives(back, ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again once another page of the app took the place of the one that started it', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const working: ThreadInfo = { ...info, threadId: 'still-working', status: 'running' };
    socket.receive({
      op: 'threads',
      threads: [working],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    expect(outcome().kind).toBe('pending');
    client.keepWhileUnfinished();
    back.receive({
      op: 'threads',
      threads: [working],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('ends at once as a drop on a host that can start a second chat after a delete', async () => {
    const olderHost = { submissionScope: 'host-instance-a' };
    const { client, socket } = connectedClient(olderHost);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();

    expectNamedADrop(outcome());
    expect(FakeSocket.sockets.flatMap(createFrames)).toHaveLength(1);
  });

  test('is not sent again when the first send is older than the time for which a repeat is safe', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(Date.now() + 5 * 60_000 + 1);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('is not sent again when only the steady clock says that the first send is too old', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await flush();
    const steadyNow = performance.now();
    const steadyClock = vi.spyOn(performance, 'now').mockReturnValue(steadyNow + 5 * 60_000 + 1);
    onTestFinished(() => steadyClock.mockRestore());
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();

    expect(createFrames(back)).toEqual([]);
    expectNamedADrop(outcome());
  });

  test('keeps the outcome of the first send and the hold on its attachments when the app itself refuses the second one', async () => {
    const attachmentRequests: string[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            attachmentRequests.push(request.kind);
            return { ok: true, kind: request.kind, draftId: crypto.randomUUID() };
          },
        },
      },
    });
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.waitFor(() => expect(createFrames(socket)).toHaveLength(1));

    socket.drop();
    await flush();
    const back = hostComesBack({ ...ANSWERS_REPEATS, maxFrameBytes: 4200 });
    await vi.waitFor(() => expectNamedADrop(outcome()));

    expect(createFrames(back)).toEqual([]);
    expect(attachmentRequests).toEqual(['create', 'retain']);
  });

  test('keeps the outcome of the first send when the second socket closes for a frame that was too large', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toHaveLength(1);
    back.drop(1009);
    await flush();
    await flush();

    expectNamedADrop(outcome());
  });

  test('ends with the refusal that the host sends for the repeat', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'error',
      code: 'unknown-thread',
      message: 'the chat this create made was deleted',
      reqId: again?.reqId ?? '',
    });
    await flush();
    await flush();

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadCreateError);
    expect((settled.error as ThreadCreateError).code).toBe('unknown-thread');
    expect(back.sent.at(-1)).toEqual({ op: 'list' });
  });

  test('ends as a drop, not as a message that was not sent, when the host does not answer the repeat in time', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(back)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);

    expectNamedADrop(outcome());
  });

  test('is sent again one time only: a second drop ends the launch, and the next socket gets no create', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(0);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(back)).toHaveLength(1);
    back.drop();
    await vi.advanceTimersByTimeAsync(0);
    expectNamedADrop(outcome());
    await msUntilNextSocket();
    const third = hostComesBack(ANSWERS_REPEATS, 3);
    await vi.advanceTimersByTimeAsync(0);

    expect(createFrames(third)).toEqual([]);
  });

  test('opens the chat as a tab when the host answers the repeat with a chat that another window closed', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'closed-elsewhere', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'closed-elsewhere' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('closed-elsewhere');
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'closed-elsewhere',
      ),
    ).toEqual([]);
  });

  test('sends no history request for an archived answer that the reconnect showed as archived', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'archived-at-reconnect', archived: true }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'archived-at-reconnect', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved' });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('archived-at-reconnect');
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'archived-at-reconnect',
      ),
    ).toEqual([]);
  });

  test('asks for the history of an archived answer that the reconnect showed as a live chat', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'live-then-closed' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'live-then-closed', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'live-then-closed' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain('live-then-closed');
    const history = { op: 'subscribe', threadId: 'live-then-closed', sinceSeq: 0 };
    expect(
      back.sent.filter(
        (frame) => frame.op === 'subscribe' && frame.threadId === 'live-then-closed',
      ),
    ).toEqual([history, history]);
  });

  test('still takes the answer to the repeat after the host refuses a frame without a request id', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    const [again] = createFrames(back);
    back.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
    await flush();
    await flush();
    expect(outcome().kind).toBe('pending');
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'answered-after-the-error' },
    });
    await flush();

    expect(outcome()).toMatchObject({
      kind: 'resolved',
      value: { threadId: 'answered-after-the-error' },
    });
  });

  test('names a stop, not a second drop, in the log when the window changes host while the repeat waits', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
    onTestFinished(() => warned.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostComesBack(ANSWERS_REPEATS);
    await flush();
    expect(createFrames(back)).toHaveLength(1);
    client.setUrl('ws://project-b/collab/thread');
    await flush();
    await flush();

    expectNamedADrop(outcome());
    expect(warned).toHaveBeenCalledWith(
      '[agent-threads] repeated create has no answer from the host',
      { kind: 'stopped' },
    );
  });

  test('sends no second history request for an archived answer whose history the host already replays', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'closed-before-the-replay' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    const closed = { ...info, threadId: 'closed-before-the-replay', archived: true, lastSeq: 0 };
    back.receive({ op: 'subscribed', threadId: closed.threadId, fromSeq: 0, info: closed });
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: closed });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: closed.threadId } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain(closed.threadId);
    expect(
      back.sent.filter((frame) => frame.op === 'subscribe' && frame.threadId === closed.threadId),
    ).toEqual([{ op: 'subscribe', threadId: closed.threadId, sinceSeq: 0 }]);
  });

  test('asks for the history of an archived answer that a roster showed as closed when the sender came back to the client', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    const live = { ...info, threadId: 'closed-while-away', lastSeq: 3 };
    const capabilities = { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS };
    back.receive({ op: 'threads', threads: [info, live], attachmentCapabilities: capabilities });
    await flush();
    const [again] = createFrames(back);
    client.keepWhileUnfinished();
    client.showAt('ws://project-a/collab/thread');
    const closed = { ...live, archived: true };
    back.receive({ op: 'threads', threads: [info, closed], attachmentCapabilities: capabilities });
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: closed });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: closed.threadId } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).toContain(closed.threadId);
    const history = { op: 'subscribe', threadId: closed.threadId, sinceSeq: 0 };
    expect(
      back.sent.filter((frame) => frame.op === 'subscribe' && frame.threadId === closed.threadId),
    ).toEqual([history, history]);
  });

  test('keeps the guess for a message that went out before a repeat that the app itself refuses', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    await flush();
    const message = track(client.promptAndConfirm(info.threadId, 'a message on the new socket'));
    await flush();
    rosterArrives(back, { ...ANSWERS_REPEATS, sendAcknowledgements: true, maxFrameBytes: 4200 });
    await vi.waitFor(() => expectNamedADrop(outcome()));
    expect(createFrames(back)).toEqual([]);
    expect(back.sent.filter((frame) => frame.op === 'prompt')).toHaveLength(1);
    expect(message().kind).toBe('pending');
    back.receive({ op: 'error', code: 'bad-frame', message: 'unrecognized frame' });
    await flush();

    expect(message()).toMatchObject({ kind: 'resolved', value: { kind: 'refused' } });
  });

  test('leaves the tab closed when the sender closed that chat while the repeat waited', async () => {
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await flush();

    socket.drop();
    await flush();
    const back = hostReopens();
    back.receive({
      op: 'threads',
      threads: [info, { ...info, threadId: 'closed-here-too' }],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...ANSWERS_REPEATS },
    });
    await flush();
    const [again] = createFrames(back);
    client.closeThread('closed-here-too');
    back.receive({
      op: 'created',
      reqId: again?.reqId ?? '',
      info: { ...info, threadId: 'closed-here-too', archived: true },
    });
    await flush();

    expect(outcome()).toMatchObject({ kind: 'resolved', value: { threadId: 'closed-here-too' } });
    expect(client.getOpenTabs().map((tab) => tab.threadId)).not.toContain('closed-here-too');
  });

  test('reports the time of the first send, not of the repeat, as the time of the request', async () => {
    vi.useFakeTimers();
    const tracked = vi.spyOn(chatOpenTimings, 'track');
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const requestedAt = performance.now();
    track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: { ...info, threadId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);

    const [, timing] = tracked.mock.calls.at(-1) ?? [];
    expect(timing).toMatchObject({ requestedAt, sentAt: requestedAt });
    expect(performance.now() - requestedAt).toBe(3_000);
    tracked.mockRestore();
  });

  test('sends the time since the click with its create frame, and none for a chat with no click', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const clickedAt = performance.now();
    await vi.advanceTimersByTimeAsync(250);

    track(newChat(client, { clickedAt }));
    await vi.advanceTimersByTimeAsync(0);
    track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);

    const [clicked, unclicked] = createFrames(socket);
    expect(clicked?.clickLead).toEqual({ msToCreateCall: 250, msToCreateFrame: 250 });
    expect(unclicked).toBeDefined();
    expect(unclicked).not.toHaveProperty('clickLead');
  });

  test('sent again after a drop counts the wait for the host in its lead, and the breadcrumb keeps the first send', async () => {
    vi.useFakeTimers();
    const breadcrumbs = vi.spyOn(console, 'info').mockImplementation(() => {});
    onTestFinished(() => breadcrumbs.mockRestore());
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const clickedAt = performance.now();
    await vi.advanceTimersByTimeAsync(250);
    track(newChat(client, { clickedAt }));
    await vi.advanceTimersByTimeAsync(0);

    socket.drop();
    await vi.advanceTimersByTimeAsync(3_000);
    const back = hostComesBack(ANSWERS_REPEATS);
    await vi.advanceTimersByTimeAsync(0);
    const [again] = createFrames(back);
    back.receive({ op: 'created', reqId: again?.reqId ?? '', info: { ...info, threadId: 'late' } });
    await vi.advanceTimersByTimeAsync(0);
    chatOpenTimings.markPainted('late');

    expect(again?.clickLead).toEqual({ msToCreateCall: 250, msToCreateFrame: 3_250 });
    const opened = breadcrumbs.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.includes(AGENT_CHAT_OPEN_BREADCRUMB))
      .map((line): unknown => JSON.parse(line));
    expect(opened).toEqual([
      expect.objectContaining({ threadId: 'late', msFromClickToRequest: 250 }),
    ]);
  });

  test('is named a drop when the host does not come back within the wait', async () => {
    vi.useFakeTimers();
    const { client, socket } = connectedClient(ANSWERS_REPEATS);
    const outcome = track(newChat(client));
    await vi.advanceTimersByTimeAsync(0);
    expect(createFrames(socket)).toHaveLength(1);

    socket.drop();
    await vi.advanceTimersByTimeAsync(16_000);

    expect(FakeSocket.sockets.flatMap(createFrames)).toHaveLength(1);
    expectNamedADrop(outcome());
  });
});

describe('requests waiting on a connection that drops', () => {
  test.each(WAITING_REQUESTS)(
    '%s ends at once with the drop named, instead of waiting out its timeout',
    async (_name, start, op) => {
      const { client, socket } = connectedClient();
      const outcome = track(start(client));
      await flush();
      expect(socket.sent.map((frame) => frame.op)).toContain(op);

      socket.drop();
      await flush();

      const settled = outcome();
      expect(settled.kind).toBe('rejected');
      if (settled.kind !== 'rejected') return;
      expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
      expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
    },
  );

  test('a queued-message edit waiting on the drop resolves, as it does when it times out', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.editQueued('t1', 'q1', 'edited'));
    await flush();
    socket.drop();
    await flush();
    expect(outcome()).toEqual({ kind: 'resolved', value: undefined });
  });

  test('a message waiting for its confirmation reads as unconfirmed', async () => {
    const { client, socket } = connectedClient({ sendAcknowledgements: true });
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    socket.drop();
    expect(await receipt).toEqual({ kind: 'unconfirmed' } satisfies PromptReceipt);
  });

  test('a channel that never opens is named unavailable, not a drop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const outcome = track(client.retryThread('t1'));
    await vi.advanceTimersByTimeAsync(8_000);
    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });

  test('a new chat that went out before the brain changed is named a drop, since it may have started', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('create');

    client.setUrl('ws://project-b/collab/thread');
    await flush();

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-dropped');
  });

  test('a new chat stopped before it went out is named unavailable, not a drop', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    const socket = latestSocket();
    const outcome = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));

    client.setUrl(null);
    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
    expect(socket.sent.map((frame) => frame.op)).not.toContain('create');
  });

  test('a request still waiting when the brain changes is named unavailable, not a drop', async () => {
    const { client, socket } = connectedClient();
    const outcome = track(client.resumeThread('t1'));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('resume');

    client.setUrl('ws://project-b/collab/thread');
    await flush();
    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });
});

describe('a socket closed because a frame was too large', () => {
  test('refuses the waiting new chat and resume with the too-large message, not as a drop, without marking the new chat too large, since the close names no request', async () => {
    const { client, socket } = connectedClient();
    const created = track(client.createThread({ agent: { source: 'custom', id: 'echo' } }));
    const resumed = track(client.resumeThread('t1'));
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toEqual(
      expect.arrayContaining(['create', 'resume']),
    );

    socket.drop(1009);
    await flush();

    const tooLarge =
      'Message too large. Your draft was kept. Remove some content or attachments and try again.';
    for (const [outcome, kind] of [
      [created(), ThreadCreateError],
      [resumed(), ThreadResumeError],
    ] as const) {
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind !== 'rejected') continue;
      expect(outcome.error).toBeInstanceOf(kind);
      expect(outcome.error).toMatchObject({ code: 'bad-frame', message: tooLarge });
    }
    const createRefusal = created();
    if (createRefusal.kind !== 'rejected') throw new Error('the new chat was not refused');
    expect(createRefusal.error).toMatchObject({ tooLarge: false });
  });
});

describe('a draft larger than the agent host takes', () => {
  test('is refused before it leaves, marked too large, as a new chat and as a message', async () => {
    const { client, socket } = connectedClient({ maxFrameBytes: 5_000 });
    const long = 'x'.repeat(2_000);

    const created = client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: long });

    await expect(created).rejects.toBeInstanceOf(ThreadCreateError);
    await expect(created).rejects.toMatchObject({ code: 'bad-frame', tooLarge: true });
    expect(await client.promptAndConfirm('t1', long)).toMatchObject({
      kind: 'refused',
      code: 'bad-frame',
      tooLarge: true,
    });
    expect(socket.sent.map((frame) => frame.op)).not.toContain('create');
    expect(socket.sent.map((frame) => frame.op)).not.toContain('prompt');
  });

  test('a refusal the agent host names keeps no too-large mark', async () => {
    const { client, socket } = connectedClient({ sendAcknowledgements: true });
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    const sent = socket.sent.find((frame) => frame.op === 'prompt');
    if (sent?.op !== 'prompt') throw new Error('no prompt went out');

    socket.receive({
      op: 'error',
      code: 'bad-frame',
      reqId: sent.reqId,
      message: 'unrecognized frame',
    });

    expect(await receipt).toEqual({
      kind: 'refused',
      code: 'bad-frame',
      reason: null,
      message: 'unrecognized frame',
    } satisfies PromptReceipt);
  });
});

describe('a message waiting for its confirmation when the brain changes', () => {
  test("is unconfirmed, never accepted on the next brain's roster", async () => {
    const { client, socket } = connectedClient();
    const receipt = client.promptAndConfirm('t1', 'hello');
    await flush();
    expect(socket.sent.map((frame) => frame.op)).toContain('prompt');

    client.setUrl('ws://project-b/collab/thread');
    const next = latestSocket();
    next.open();
    next.receive({ op: 'threads', threads: [] });

    expect(await receipt).toEqual({ kind: 'unconfirmed' } satisfies PromptReceipt);
  });
});

describe('connection status', () => {
  test('a socket that cannot even be built reads as closed while it waits to retry, then retries', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    vi.stubGlobal(
      'WebSocket',
      class extends FakeSocket {
        constructor(url: string) {
          attempts += 1;
          if (attempts === 1) throw new Error('blocked');
          super(url);
        }
      },
    );
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    expect(client.getConnectionStatus()).toBe('closed');
    await vi.advanceTimersByTimeAsync(500);
    expect(attempts).toBe(2);
    expect(client.getConnectionStatus()).toBe('connecting');
  });

  test('reconnects back off from half a second, doubling to fifteen, and start over after an open', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().open();
    const waits: number[] = [];
    for (let round = 0; round < 7; round += 1) {
      latestSocket().drop();
      waits.push(await msUntilNextSocket());
    }
    expect(waits).toEqual([500, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000]);

    latestSocket().open();
    const before = FakeSocket.sockets.length;
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.sockets.length).toBe(before + 1);
  });

  test('a client whose brain was cleared after a drop never reconnects', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().open();
    latestSocket().drop();
    client.setUrl(null);
    await expect(msUntilNextSocket()).rejects.toThrow(/no reconnect within/);
    expect(client.getConnectionStatus()).toBe('idle');
  });

  test('a first socket that never opens is retried after half a second, then a second', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(499);
    expect(FakeSocket.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.sockets).toHaveLength(2);

    latestSocket().drop();
    await vi.advanceTimersByTimeAsync(999);
    expect(FakeSocket.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(FakeSocket.sockets).toHaveLength(3);
  });
});

const readyThread: ThreadInfo = { ...info, status: 'ready' };

function clientWithSettledRoster(capabilities?: { sendAcknowledgements?: true }) {
  vi.stubGlobal('WebSocket', FakeSocket);
  const client = newClient();
  client.setUrl('ws://project-a/collab/thread');
  const socket = latestSocket();
  socket.open();
  socket.receive({
    op: 'threads',
    threads: [readyThread],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024, ...capabilities },
  });
  return { client, socket };
}

function sentReqId(socket: FakeSocket, op: ThreadClientFrame['op']): string {
  const frame = socket.sent.find((sent) => sent.op === op);
  if (frame === undefined || !('reqId' in frame) || frame.reqId === undefined) {
    throw new Error(`no ${op} frame was sent`);
  }
  return frame.reqId;
}

const TURN_REQUESTS = [
  {
    name: 'a new chat',
    op: 'create',
    start: (client: AgentThreadClient) =>
      client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'hello' }),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'created', reqId, info: { ...readyThread, threadId: 't2', status: 'running' } },
    ],
    settledThreads: [readyThread, { ...readyThread, threadId: 't2' }],
  },
  {
    name: 'a resume',
    op: 'resume',
    start: (client: AgentThreadClient) => client.resumeThread('t1', 'hello'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'resumed', reqId, info: { ...readyThread, status: 'running' } },
    ],
    settledThreads: [readyThread],
  },
  {
    name: 'a retry',
    op: 'retry',
    start: (client: AgentThreadClient) => client.retryThread('t1'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'retried', reqId, info: { ...readyThread, status: 'running' } },
    ],
    settledThreads: [readyThread],
  },
  {
    name: 'a message',
    op: 'prompt',
    start: (client: AgentThreadClient) => client.promptAndConfirm('t1', 'hello'),
    answer: (reqId: string): ThreadServerFrame[] => [
      { op: 'info', info: { ...readyThread, status: 'running' } },
      { op: 'message_accepted', reqId },
    ],
    settledThreads: [readyThread],
  },
] as const;

describe('a client the window leaves while a request that starts a turn waits for its answer', () => {
  test.each(TURN_REQUESTS)(
    'with $name waiting, keeps its connection until the turn settles, then lets go',
    async ({ op, start, answer, settledThreads }) => {
      const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
      const outcome = track(start(client));
      await flush();
      const reqId = sentReqId(socket, op);

      client.keepWhileUnfinished();
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      for (const frame of answer(reqId)) socket.receive(frame);
      await flush();
      expect(outcome().kind).toBe('resolved');
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      const listsBefore = socket.sent.filter((frame) => frame.op === 'list').length;
      const running = answer(reqId).flatMap((frame) => ('info' in frame ? [frame.info] : []));
      for (const turn of running)
        socket.receive({ op: 'info', info: { ...turn, status: 'ready' } });
      expect(socket.sent.filter((frame) => frame.op === 'list').length).toBeGreaterThan(
        listsBefore,
      );
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      socket.receive({ op: 'threads', threads: [...settledThreads] });
      expect(socket.readyState).not.toBe(FakeSocket.OPEN);
    },
  );

  test.each(TURN_REQUESTS)(
    'with $name that reaches its deadline unanswered, lets go once the host roster shows nothing running',
    async ({ op, start }) => {
      vi.useFakeTimers();
      const { client, socket } = clientWithSettledRoster({ sendAcknowledgements: true });
      const outcome = track(start(client));
      await flush();
      sentReqId(socket, op);

      client.keepWhileUnfinished();
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      const listsBefore = socket.sent.filter((frame) => frame.op === 'list').length;
      await vi.runOnlyPendingTimersAsync();
      expect(outcome().kind).not.toBe('pending');
      expect(socket.sent.filter((frame) => frame.op === 'list').length).toBeGreaterThan(
        listsBefore,
      );
      expect(socket.readyState).toBe(FakeSocket.OPEN);

      socket.receive({ op: 'threads', threads: [readyThread] });
      expect(socket.readyState).not.toBe(FakeSocket.OPEN);
    },
  );

  test('with a new chat the host refuses, lets go once the host roster shows nothing running', async () => {
    const { client, socket } = clientWithSettledRoster();
    const outcome = track(
      client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'hello' }),
    );
    await flush();
    const reqId = sentReqId(socket, 'create');

    client.keepWhileUnfinished();
    expect(socket.readyState).toBe(FakeSocket.OPEN);

    socket.receive({ op: 'error', code: 'install-failed', message: 'no agent', reqId });
    await flush();
    const ended = outcome();
    expect(ended.kind).toBe('rejected');
    if (ended.kind === 'rejected') expect(ended.error).toBeInstanceOf(ThreadCreateError);
    expect(socket.sent.at(-1)?.op).toBe('list');
    expect(socket.readyState).toBe(FakeSocket.OPEN);

    socket.receive({ op: 'threads', threads: [readyThread] });
    expect(socket.readyState).not.toBe(FakeSocket.OPEN);
  });
});

describe('a new chat that waits for its connection, attachment folder and settings', () => {
  const AGENT = { source: 'custom', id: 'echo' } as const;
  const DRAFT_ID = '22222222-2222-4222-8222-222222222222';
  const ROSTER: ThreadServerFrame = {
    op: 'threads',
    threads: [],
    attachmentCapabilities: { pathOnly: true, maxFrameBytes: 1024 * 1024 },
  };

  type FolderRequest = {
    readonly kind: string;
    readonly draftId?: string;
    readonly deliveryId?: string;
  };

  function desktopFolders(answer: (request: FolderRequest) => Promise<unknown>): FolderRequest[] {
    const requests: FolderRequest[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: (request: FolderRequest) => {
            requests.push(request);
            return answer(request);
          },
        },
      },
    });
    return requests;
  }

  function folderMade(request: FolderRequest): Promise<unknown> {
    return Promise.resolve(
      request.kind === 'create'
        ? { ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' }
        : { ok: true, kind: request.kind },
    );
  }

  function holdRefused(request: FolderRequest): Promise<unknown> {
    return request.kind === 'retain'
      ? Promise.resolve({ ok: false, reason: 'storage-failed' })
      : folderMade(request);
  }

  function createFramesOf(socket: FakeSocket): ThreadClientFrame[] {
    return socket.sent.filter((frame) => frame.op === 'create');
  }

  function unopenedClient(): { client: AgentThreadClient; socket: FakeSocket } {
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    return { client, socket: latestSocket() };
  }

  test('starts its socket while its attachment folder is still being made', async () => {
    const folder = Promise.withResolvers<unknown>();
    desktopFolders((request) => (request.kind === 'create' ? folder.promise : folderMade(request)));
    const { client, socket } = connectedClient();
    socket.drop();
    await flush();
    const socketsBefore = FakeSocket.sockets.length;

    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});
    await flush();

    expect(FakeSocket.sockets).toHaveLength(socketsBefore + 1);
    folder.resolve({ ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' });
    const reconnected = latestSocket();
    reconnected.open();
    reconnected.receive(ROSTER);
    await vi.waitFor(() => expect(createFramesOf(reconnected)).toHaveLength(1));
    expect(createFramesOf(reconnected)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
  });

  test('rides out a socket drop after a ready start while its attachment folder is still being made', async () => {
    const folder = Promise.withResolvers<unknown>();
    desktopFolders((request) => (request.kind === 'create' ? folder.promise : folderMade(request)));
    const { client, socket } = connectedClient();
    const outcome = track(client.createThread({ agent: AGENT, prompt: 'hello' }));
    await flush();
    const socketsBefore = FakeSocket.sockets.length;

    socket.drop();
    await flush();
    folder.resolve({ ok: true, kind: 'create', draftId: DRAFT_ID, directory: '/tmp/draft' });
    await vi.waitFor(() => expect(FakeSocket.sockets).toHaveLength(socketsBefore + 1));
    const reconnected = latestSocket();
    reconnected.open();
    reconnected.receive(ROSTER);

    await vi.waitFor(() => expect(createFramesOf(reconnected)).toHaveLength(1));
    expect(createFramesOf(reconnected)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
    expect(outcome().kind).toBe('pending');
  });

  test('holds its attachment folder while the host still answers the handshake, and sends create once both are done', async () => {
    const requests = desktopFolders(folderMade);
    const { client, socket } = unopenedClient();
    socket.open();

    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});

    await vi.waitFor(() => expect(requests.map(({ kind }) => kind)).toEqual(['create', 'retain']));
    expect(createFramesOf(socket)).toEqual([]);
    socket.receive(ROSTER);
    await vi.waitFor(() => expect(createFramesOf(socket)).toHaveLength(1));
    expect(createFramesOf(socket)[0]).toMatchObject({ attachmentDraftId: DRAFT_ID });
  });

  test('lets go of the folder it held when the host never answers, and ends with the channel unavailable', async () => {
    vi.useFakeTimers();
    const requests = desktopFolders(folderMade);
    const { client } = unopenedClient();
    const outcome = track(client.createThread({ agent: AGENT, prompt: 'hello' }));

    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
    await vi.waitFor(() =>
      expect(requests.map(({ kind }) => kind)).toEqual(['create', 'retain', 'release']),
    );
    expect(requests[2]).toMatchObject({ draftId: DRAFT_ID, deliveryId: requests[1]?.deliveryId });
  });

  test('a chosen folder that cannot be held ends it as attachments unavailable, with no create sent', async () => {
    desktopFolders(holdRefused);
    const { client, socket } = connectedClient();
    const outcome = track(
      client.createThread({ agent: AGENT, prompt: 'hello', attachmentDraftId: DRAFT_ID }),
    );

    await vi.waitFor(() => expect(outcome().kind).toBe('rejected'));

    const settled = outcome();
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadAttachmentsUnavailableError);
    expect(createFramesOf(socket)).toEqual([]);
  });

  test('a chosen folder that cannot be held on a channel that never opens ends it as the channel unavailable', async () => {
    vi.useFakeTimers();
    desktopFolders(holdRefused);
    const { client } = unopenedClient();
    const outcome = track(
      client.createThread({ agent: AGENT, prompt: 'hello', attachmentDraftId: DRAFT_ID }),
    );

    await vi.advanceTimersByTimeAsync(8_000);

    const settled = outcome();
    expect(settled.kind).toBe('rejected');
    if (settled.kind !== 'rejected') return;
    expect(settled.error).toBeInstanceOf(ThreadChannelUnavailableError);
    expect((settled.error as ThreadChannelUnavailableError).code).toBe('channel-unavailable');
  });

  test('leaves in the same task when the channel is ready, it needs no folder and its settings are known', () => {
    const { client, socket } = connectedClient();

    void client
      .createThread({ agent: AGENT, prompt: 'hello', newChatSettings: { configOptions: {} } })
      .catch(() => {});

    expect(createFramesOf(socket)).toHaveLength(1);
  });
});

describe('an intent to start a chat', () => {
  const AGENT = { source: 'custom', id: 'echo' } as const;

  function intentFrames(socket: FakeSocket): ThreadClientFrame[] {
    return socket.sent.filter((frame) => frame.op === 'intent' || frame.op === 'intent_withdraw');
  }

  test('reaches a host that announces early starts', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);

    expect(intentFrames(socket)).toEqual([{ op: 'intent', agent: AGENT }]);
  });

  test('is not sent to a host that does not announce early starts', async () => {
    const { client, socket } = connectedClient();

    await client.signalIntent(AGENT);
    client.closeThread('t1');

    expect(socket.sent.at(-1)?.op).toBe('close');
    expect(intentFrames(socket)).toEqual([]);
  });

  test('is withdrawn when the window leaves the brain', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });
    await client.signalIntent(AGENT);

    client.keepWhileUnfinished();

    expect(intentFrames(socket).map((frame) => frame.op)).toEqual(['intent', 'intent_withdraw']);
  });

  test('goes out before a create that starts while it is still on its way, and that create uses its attachment folder', async () => {
    const draftId = '11111111-1111-4111-8111-111111111111';
    const folder = Promise.withResolvers<unknown>();
    const requests: string[] = [];
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: (request: { kind: string }) => {
            requests.push(request.kind);
            return request.kind === 'create'
              ? folder.promise
              : Promise.resolve({ ok: true, kind: request.kind });
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });

    const signalled = client.signalIntent(AGENT);
    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(() => {});
    await flush();
    expect(socket.sent.filter((frame) => frame.op === 'create')).toEqual([]);

    folder.resolve({ ok: true, kind: 'create', draftId, directory: '/tmp/draft' });
    await signalled;
    await vi.waitFor(() =>
      expect(socket.sent.filter((frame) => frame.op === 'create')).toHaveLength(1),
    );

    expect(
      socket.sent
        .filter((frame) => frame.op === 'intent' || frame.op === 'create')
        .map((frame) => [frame.op, 'attachmentDraftId' in frame ? frame.attachmentDraftId : null]),
    ).toEqual([
      ['intent', draftId],
      ['create', draftId],
    ]);
    expect(requests.filter((kind) => kind === 'create')).toHaveLength(1);
  });

  test('is sent again when the same agent is signalled after a withdraw that came while the first was on its way', async () => {
    const folder = Promise.withResolvers<void>();
    let folders = 0;
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            folders += 1;
            const draftId = `${folders}1111111-1111-4111-8111-111111111111`;
            await folder.promise;
            return { ok: true, kind: 'create', draftId, directory: '/tmp/draft' };
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });

    const first = client.signalIntent(AGENT);
    await flush();
    client.withdrawIntent();
    const second = client.signalIntent(AGENT);
    folder.resolve();
    await Promise.all([first, second]);

    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT, attachmentDraftId: '21111111-1111-4111-8111-111111111111' },
    ]);
  });

  function desktopFolders() {
    const requests: Array<{ kind: string; draftId?: string }> = [];
    let made = 0;
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string; draftId?: string }) => {
            requests.push(request);
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            made += 1;
            const draftId = `${made}1111111-1111-4111-8111-111111111111`;
            return { ok: true, kind: 'create', draftId, directory: '/tmp/draft' };
          },
        },
      },
    });
    return requests;
  }

  test('keeps one attachment folder for a repeated signal, and discards it at a withdraw', async () => {
    const requests = desktopFolders();
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);
    await client.signalIntent(AGENT);
    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT, attachmentDraftId: '11111111-1111-4111-8111-111111111111' },
      { op: 'intent', agent: AGENT, attachmentDraftId: '11111111-1111-4111-8111-111111111111' },
    ]);

    client.withdrawIntent();
    await vi.waitFor(() =>
      expect(requests).toEqual([
        { kind: 'create' },
        { kind: 'discard', draftId: '11111111-1111-4111-8111-111111111111' },
      ]),
    );
  });

  test('makes a new attachment folder for a signal that comes 12 hours after the first, before the desktop sweep can remove the old one', async () => {
    const requests = desktopFolders();
    const { client, socket } = connectedClient({ earlyStart: true });
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    const start = Date.now();
    now.mockReturnValue(start);

    await client.signalIntent(AGENT);
    now.mockReturnValue(start + 12 * 60 * 60 * 1000 - 1);
    await client.signalIntent(AGENT);

    expect(intentFrames(socket).at(-1)).toEqual({
      op: 'intent',
      agent: AGENT,
      attachmentDraftId: '11111111-1111-4111-8111-111111111111',
    });
    expect(requests).toEqual([{ kind: 'create' }]);

    now.mockReturnValue(start + 12 * 60 * 60 * 1000);
    await client.signalIntent(AGENT);

    expect(intentFrames(socket).at(-1)).toEqual({
      op: 'intent',
      agent: AGENT,
      attachmentDraftId: '21111111-1111-4111-8111-111111111111',
    });
    await vi.waitFor(() =>
      expect(requests).toContainEqual({
        kind: 'discard',
        draftId: '11111111-1111-4111-8111-111111111111',
      }),
    );
  });

  test('does not hold a create while the channel is down', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    const client = newClient();
    client.setUrl('ws://project-a/collab/thread');
    void client.signalIntent(AGENT).catch(() => {});
    const failure = vi.fn();
    void client.createThread({ agent: AGENT, prompt: 'hello' }).catch(failure);

    await vi.advanceTimersByTimeAsync(8_000);

    expect(failure).toHaveBeenCalledTimes(1);
  });

  test('is sent again when the new-chat settings change after the focus', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });

    await client.signalIntent(AGENT);
    client.newChat.follow(AGENT, 'defaults');
    client.newChat.follow(AGENT, 'plan mode');
    await vi.waitFor(() => expect(intentFrames(socket)).toHaveLength(2));

    expect(intentFrames(socket)).toEqual([
      { op: 'intent', agent: AGENT },
      { op: 'intent', agent: AGENT },
    ]);
  });

  test('is not sent again for a settings change once the focus is older than the early start lifetime', async () => {
    const { client, socket } = connectedClient({ earlyStart: true });
    const now = vi.spyOn(Date, 'now');
    onTestFinished(() => now.mockRestore());
    const start = Date.now();
    now.mockReturnValue(start);

    await client.signalIntent(AGENT);
    now.mockReturnValue(start + 5 * 60 * 1000);
    client.newChat.follow(AGENT, 'plan mode');
    await flush();

    expect(intentFrames(socket)).toEqual([{ op: 'intent', agent: AGENT }]);
  });

  test('a create for another agent does not wait for an intent on its way, and that intent is not sent after it', async () => {
    const folder = Promise.withResolvers<void>();
    vi.stubGlobal('window', {
      okDesktop: {
        chatAttachments: {
          dispatch: async (request: { kind: string }) => {
            if (request.kind !== 'create') return { ok: true, kind: request.kind };
            await folder.promise;
            return {
              ok: true,
              kind: 'create',
              draftId: '11111111-1111-4111-8111-111111111111',
              directory: '/tmp/draft',
            };
          },
        },
      },
    });
    const { client, socket } = connectedClient({ earlyStart: true });
    const OTHER = { source: 'custom', id: 'other' } as const;

    const signalled = client.signalIntent(AGENT);
    void client.createThread({ agent: OTHER, prompt: 'hello' }).catch(() => {});
    folder.resolve();
    await signalled;
    await vi.waitFor(() =>
      expect(socket.sent.filter((frame) => frame.op === 'create')).toHaveLength(1),
    );

    expect(intentFrames(socket)).toEqual([]);
  });

  test('is not withdrawn by a window that sent none', () => {
    const { client, socket } = connectedClient({ earlyStart: true });

    client.keepWhileUnfinished();

    expect(intentFrames(socket)).toEqual([]);
  });
});
