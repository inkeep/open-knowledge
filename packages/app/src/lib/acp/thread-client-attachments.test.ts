import { parseThreadClientFrame } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AgentThreadClient } from './thread-client';

class Socket {
  static OPEN = 1;
  static instances: Socket[] = [];
  static initialReadyState = 1;
  readyState = Socket.initialReadyState;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  constructor() {
    Socket.instances.push(this);
  }
  send(raw: string): void {
    this.sent.push(raw);
  }
  close(): void {
    this.readyState = 3;
  }
}
const clients: AgentThreadClient[] = [];
function connect(maxFrameBytes?: number, brainFiles = false) {
  vi.stubGlobal('WebSocket', Socket);
  const client = new AgentThreadClient();
  clients.push(client);
  client.setUrl('ws://test/collab/thread');
  const socket = Socket.instances.at(-1);
  if (socket === undefined) throw new Error('No socket');
  socket.onopen?.();
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      ...(maxFrameBytes === undefined
        ? {}
        : {
            attachmentCapabilities: {
              pathOnly: true,
              maxFrameBytes,
              ...(brainFiles ? { projectFiles: true } : {}),
            },
          }),
    }),
  );
  socket.sent = [];
  return { client, socket };
}
afterEach(() => {
  for (const client of clients.splice(0)) client.setUrl(null);
  Socket.instances = [];
  Socket.initialReadyState = 1;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
test('an encoded multibyte passage over the local frame ceiling is refused without sending it', async () => {
  const { client, socket } = connect(1024 * 1024);
  const passage = '界'.repeat((700 * 1024) / 3);
  const receipt = await client.promptAndConfirm('thread', passage, [
    {
      kind: 'blob',
      name: 'passage',
      mimeType: 'text/plain',
      textPayload: true,
      data: 'x'.repeat(500 * 1024),
      sizeBytes: 500 * 1024,
    },
  ]);
  expect(receipt).toMatchObject({ kind: 'refused' });
  expect(socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt')).toEqual(
    [],
  );
});

test.each(['create', 'resume', 'steer'] as const)(
  'an oversized %s frame is rejected with its originating request',
  async (op) => {
    const { client, socket } = connect(1024 * 1024);
    const text = 'x'.repeat(1024 * 1024);
    if (op === 'create')
      await expect(
        client.createThread({ agent: { source: 'custom', id: 'echo' }, prompt: text }),
      ).rejects.toThrow('Message too large');
    else if (op === 'resume')
      await expect(client.resumeThread('thread', text)).rejects.toThrow('Message too large');
    else
      expect(await client.steerAndConfirm('thread', text)).toMatchObject({
        kind: 'refused',
        message: expect.stringContaining('Message too large'),
      });
    expect(socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === op)).toEqual([]);
  },
);

test.each(['create', 'prompt', 'steer', 'resume'] as const)(
  'an older server receives %s paths as text without an unknown attachment kind',
  async (op) => {
    const { client, socket } = connect();
    const parts = [
      {
        kind: 'path' as const,
        name: 'private.pdf',
        path: '/Downloads/private.pdf',
        attachmentKind: 'file' as const,
        sizeBytes: 4,
      },
    ];
    const pending =
      op === 'create'
        ? client
            .createThread({
              agent: { source: 'custom', id: 'echo' },
              prompt: 'read',
              attachments: parts,
            })
            .catch(() => null)
        : op === 'resume'
          ? client.resumeThread('thread', 'read', parts).catch(() => null)
          : op === 'steer'
            ? client.steerAndConfirm('thread', 'read', parts)
            : client.promptAndConfirm('thread', 'read', parts);
    await vi.waitFor(() =>
      expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === op)).toBe(true),
    );
    const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === op);
    if (frame === undefined || frame === null || !('attachments' in frame))
      throw new Error('No draft frame');
    expect(frame.attachments).toEqual([]);
    expect('content' in frame ? frame.content : frame.prompt).toBe(
      'read\n\n/Downloads/private.pdf',
    );
    client.receiveServerFrame(
      JSON.stringify({ op: 'error', code: 'bad-frame', reqId: frame.reqId, message: 'rejected' }),
    );
    await pending;
  },
);

test('the cloud frame budget admits a passage that the local budget refuses', async () => {
  const { client, socket } = connect(8 * 1024 * 1024);
  const pending = client.promptAndConfirm('thread', '界'.repeat(500_000));
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 8 * 1024 * 1024 },
    }),
  );
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('a socket overflow refuses the outstanding draft promptly', async () => {
  const { client, socket } = connect();
  const pending = client.promptAndConfirm('thread', 'keep this exact draft');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  socket.readyState = 3;
  socket.onclose?.({ code: 1009 });
  expect(await pending).toMatchObject({
    kind: 'refused',
    message: expect.stringContaining('Message too large'),
  });
});

test('overlapping sends keep their own refusal and acceptance receipts', async () => {
  const { client, socket } = connect();
  const first = client.promptAndConfirm('thread', 'first draft');
  const second = client.steerAndConfirm('thread', 'second draft');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame?.op !== 'prompt') throw new Error('No first frame');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      reqId: frame.reqId,
      code: 'bad-frame',
      message: 'first rejected',
    }),
  );
  expect(await first).toMatchObject({ kind: 'refused', message: 'first rejected' });
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'steer')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await second).toEqual({ kind: 'accepted' });
});

test('an old server bad-frame without an id refuses the latest outstanding send', async () => {
  const { client, socket } = connect();
  const pending = client.promptAndConfirm('thread', 'preserve me');
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  client.receiveServerFrame(
    JSON.stringify({ op: 'error', code: 'bad-frame', message: 'old server rejected frame' }),
  );
  expect(await pending).toMatchObject({ kind: 'refused', message: 'old server rejected frame' });
});

test('an unrelated roster cannot confirm a send on an acknowledgment-capable host', async () => {
  vi.useFakeTimers();
  const { client, socket } = connect(1024 * 1024);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes: 1024 * 1024,
        sendAcknowledgements: true,
      },
    }),
  );
  let settled = false;
  const pending = client.promptAndConfirm('thread', 'keep until acknowledged').then((result) => {
    settled = true;
    return result;
  });
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame?.op !== 'prompt') throw new Error('No prompt');
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.advanceTimersByTimeAsync(0);
  expect(settled).toBe(false);
  client.receiveServerFrame(JSON.stringify({ op: 'message_accepted', reqId: frame.reqId }));
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('a send waiting for a reconnect is delivered once the socket opens', async () => {
  const { client, socket } = connect();
  socket.readyState = 3;
  socket.onclose?.({ code: 1006 });
  Socket.initialReadyState = 0;
  const pending = client.promptAndConfirm('thread', 'draft during reconnect');
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  const reconnecting = Socket.instances.at(-1);
  if (reconnecting === undefined) throw new Error('No reconnecting socket');
  expect(
    reconnecting.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt'),
  ).toBe(false);
  reconnecting.readyState = 1;
  reconnecting.onopen?.();
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.waitFor(() =>
    expect(
      reconnecting.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt'),
    ).toHaveLength(1),
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await pending).toEqual({ kind: 'accepted' });
});

test('attachment error logging contains its bounded code without the file diagnostic', () => {
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { client } = connect();
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      code: 'bad-frame',
      message: '/Downloads/nonce-frame-private.pdf',
    }),
  );
  expect(warning).toHaveBeenCalledWith('[agent-threads] server error frame:', 'bad-frame');
  expect(JSON.stringify(warning.mock.calls)).not.toContain('nonce-frame-private');
});

test('a first cloud send waits for the host budget and attachment capabilities', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', Socket);
  const client = new AgentThreadClient();
  clients.push(client);
  client.setUrl('ws://cloud/collab/thread');
  const socket = Socket.instances.at(-1);
  if (socket === undefined) throw new Error('No socket');
  socket.onopen?.();
  const pending = client
    .createThread({ agent: { source: 'custom', id: 'echo' }, prompt: 'x'.repeat(1_500_000) })
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(
    socket.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'create'),
  ).toHaveLength(0);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: { pathOnly: true, maxFrameBytes: 8 * 1024 * 1024 },
    }),
  );
  await vi.advanceTimersByTimeAsync(0);
  const create = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'create');
  expect(create?.op).toBe('create');
  if (create?.op !== 'create') throw new Error('No create frame');
  client.receiveServerFrame(
    JSON.stringify({
      op: 'error',
      code: 'bad-frame',
      reqId: create.reqId,
      message: 'test rejection',
    }),
  );
  await pending;
});

describe.each([
  ['local', 1024 * 1024],
  ['cloud', 8 * 1024 * 1024],
  ['legacy', undefined],
] as const)('%s frame measurement', (_host, maximum) => {
  test.each(['create', 'prompt', 'steer', 'resume'] as const)(
    '%s serializes and measures its encoded draft exactly once',
    async (op) => {
      const { client, socket } = connect(maximum);
      const stringify = vi.spyOn(JSON, 'stringify');
      const encode = vi.spyOn(TextEncoder.prototype, 'encode');
      const attachments = [
        {
          kind: 'path' as const,
          name: 'frame-界.pdf',
          path: '/Downloads/frame-界.pdf',
          attachmentKind: 'file' as const,
          sizeBytes: 4,
        },
      ];
      const text = 'Read 界\n"quoted"';
      const pending =
        op === 'create'
          ? client.createThread({
              agent: { source: 'custom', id: 'echo' },
              prompt: text,
              attachments,
            })
          : op === 'resume'
            ? client.resumeThread('thread', text, attachments)
            : op === 'steer'
              ? client.steerAndConfirm('thread', text, attachments)
              : client.promptAndConfirm('thread', text, attachments);
      await vi.waitFor(() =>
        expect(socket.sent.filter((raw) => parseThreadClientFrame(raw)?.op === op)).toHaveLength(1),
      );
      const raw = socket.sent.find((value) => parseThreadClientFrame(value)?.op === op);
      if (raw === undefined) throw new Error('No draft frame');
      const frame = parseThreadClientFrame(raw);
      if (frame?.op !== op) throw new Error('Wrong draft frame');
      if (op === 'create' || op === 'resume') {
        client.receiveServerFrame(
          JSON.stringify({
            op: op === 'create' ? 'created' : 'resumed',
            reqId: frame.reqId,
            info: {
              threadId: 'thread',
              agent: { id: 'echo', name: 'Echo', source: 'custom' },
              title: 'Echo',
              status: 'ready',
              createdAt: 1,
              lastActivityAt: 1,
              lastSeq: -1,
            },
          }),
        );
      } else {
        client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
      }
      await pending;
      expect(
        stringify.mock.calls.filter(
          ([value]) =>
            value !== null && typeof value === 'object' && 'op' in value && value.op === op,
        ),
      ).toHaveLength(1);
      expect(encode).toHaveBeenCalledTimes(1);
      expect(encode).toHaveBeenCalledWith(raw);
      expect(encode.mock.results[0]).toMatchObject({
        type: 'return',
        value: { byteLength: Buffer.byteLength(raw, 'utf8') },
      });
      expect(Buffer.byteLength(raw, 'utf8')).toBeGreaterThan(raw.length);
      expect('content' in frame ? frame.content : frame.prompt).toBe(
        maximum === undefined ? `${text}\n\n/Downloads/frame-界.pdf` : text,
      );
      expect(frame.attachments).toEqual(maximum === undefined ? [] : attachments);
    },
  );
});

test('a same-URL reconnect waits for its own legacy handshake before sending paths', async () => {
  const { client, socket } = connect(1024 * 1024);
  client.receiveServerFrame(
    JSON.stringify({
      op: 'threads',
      threads: [],
      attachmentCapabilities: {
        pathOnly: true,
        maxFrameBytes: 1048576,
        sendAcknowledgements: true,
      },
    }),
  );
  const originalRoster = client.getInitialRosterThreadIds();
  socket.close();
  socket.onclose?.({ code: 1006 });
  const receipt = client.promptAndConfirm('thread', 'read', [
    {
      kind: 'path',
      path: '/Downloads/reconnect.pdf',
      name: 'reconnect.pdf',
      attachmentKind: 'file',
      sizeBytes: 4,
    },
  ]);
  await vi.waitFor(() => expect(Socket.instances).toHaveLength(2));
  const next = Socket.instances[1];
  if (next === undefined) throw new Error('No replacement socket');
  next.onopen?.();
  await Promise.resolve();
  await Promise.resolve();
  expect(next.sent.map(parseThreadClientFrame).filter((frame) => frame?.op === 'prompt')).toEqual(
    [],
  );
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  await vi.waitFor(() =>
    expect(next.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  expect(
    next.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt'),
  ).toMatchObject({ content: 'read\n\n/Downloads/reconnect.pdf', attachments: [] });
  client.receiveServerFrame(JSON.stringify({ op: 'threads', threads: [] }));
  expect(await receipt).toEqual({ kind: 'accepted' });
  expect(client.getInitialRosterThreadIds()).toBe(originalRoster);
});

async function sentAttachments(
  client: AgentThreadClient,
  socket: Socket,
  parts: Parameters<AgentThreadClient['promptAndConfirm']>[2],
) {
  const pending = client.promptAndConfirm('thread', 'read', parts);
  await vi.waitFor(() =>
    expect(socket.sent.map(parseThreadClientFrame).some((frame) => frame?.op === 'prompt')).toBe(
      true,
    ),
  );
  const frame = socket.sent.map(parseThreadClientFrame).find((frame) => frame?.op === 'prompt');
  if (frame === undefined || frame === null || !('attachments' in frame))
    throw new Error('No draft frame');
  client.receiveServerFrame(
    JSON.stringify({ op: 'error', code: 'bad-frame', reqId: frame.reqId, message: 'rejected' }),
  );
  await pending;
  return frame.attachments;
}

const brainParts = [
  { kind: 'project-file' as const, path: 'notes/index.md', name: 'index', open: true as const },
  { kind: 'project-file' as const, path: 'plans/roadmap.md', name: 'roadmap' },
];

test('a server without brain-file support gets mentions as files and no open page', async () => {
  const { client, socket } = connect(1024 * 1024);
  expect(await sentAttachments(client, socket, brainParts)).toEqual([
    { kind: 'file', path: 'plans/roadmap.md', name: 'roadmap' },
  ]);
});

test('a server that supports brain files gets them unchanged', async () => {
  const { client, socket } = connect(1024 * 1024, true);
  expect(await sentAttachments(client, socket, brainParts)).toEqual(brainParts);
});

test('the open page is offered only while the connected host delivers it', () => {
  expect(connect(1024 * 1024).client.getDeliversOpenFile()).toBe(false);
  expect(connect().client.getDeliversOpenFile()).toBe(false);
  expect(connect(1024 * 1024, true).client.getDeliversOpenFile()).toBe(true);
});
