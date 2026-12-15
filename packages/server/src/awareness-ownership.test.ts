import { type Extension, Hocuspocus, MessageType } from '@hocuspocus/server';
import * as encoding from 'lib0/encoding';
import { afterEach, describe, expect, test } from 'vitest';
import { createAwarenessOwnershipExtension } from './awareness-ownership.ts';

const TAB_CLIENT = 4242;
const DOC = '__system__';

function frame(type: MessageType, write: (encoder: encoding.Encoder) => void): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, DOC);
  encoding.writeVarUint(encoder, type);
  write(encoder);
  return encoding.toUint8Array(encoder);
}

function awarenessUpdate(clock: number, state: object | null): Uint8Array {
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, TAB_CLIENT);
  encoding.writeVarUint(encoder, clock);
  encoding.writeVarString(encoder, JSON.stringify(state));
  return encoding.toUint8Array(encoder);
}

async function until(check: () => boolean, label: string): Promise<void> {
  const started = performance.now();
  while (!check()) {
    if (performance.now() - started > 5_000) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe('awareness ownership', () => {
  let hocuspocus: Hocuspocus | undefined;

  afterEach(() => {
    hocuspocus?.closeConnections();
    hocuspocus = undefined;
  });

  async function tabStateAfterClose(
    extensions: Extension[],
    announcements: Array<[number, object | null]>,
  ): Promise<boolean> {
    const lifecycle = { connected: 0, disconnected: 0 };
    const server = new Hocuspocus({
      quiet: true,
      flushDelay: false,
      extensions: [
        ...extensions,
        {
          async connected() {
            lifecycle.connected += 1;
          },
          async onDisconnect() {
            lifecycle.disconnected += 1;
          },
        },
      ],
    });
    hocuspocus = server;
    await server.openDirectConnection(DOC);
    const document = server.documents.get(DOC);
    if (!document) throw new Error(`${DOC} did not load`);
    const connection = server.handleConnection(
      { send() {}, close() {}, readyState: 1 },
      new Request('http://localhost/collab'),
    );
    connection.handleMessage(
      frame(MessageType.Auth, (encoder) => {
        encoding.writeVarUint(encoder, 0);
        encoding.writeVarString(encoder, '');
      }),
    );
    await until(() => lifecycle.connected > 0, 'tab connection');
    for (const [clock, state] of announcements) {
      connection.handleMessage(
        frame(MessageType.Awareness, (encoder) =>
          encoding.writeVarUint8Array(encoder, awarenessUpdate(clock, state)),
        ),
      );
      await until(
        () => document.awareness.meta.get(TAB_CLIENT)?.clock === clock,
        `awareness clock ${clock}`,
      );
    }
    expect(document.awareness.getStates().has(TAB_CLIENT)).toBe(true);
    connection.handleClose();
    await until(() => lifecycle.disconnected > 0, 'tab disconnect');
    return document.awareness.getStates().has(TAB_CLIENT);
  }

  const reannounced: Array<[number, object | null]> = [
    [1, { humanPresence: { currentDoc: 'one' } }],
    [2, null],
    [3, { humanPresence: { currentDoc: 'two' } }],
  ];

  test('a tab that cleared and re-announced its presence leaves nothing behind when it closes', async () => {
    expect(await tabStateAfterClose([createAwarenessOwnershipExtension()], reannounced)).toBe(
      false,
    );
  });

  test('without it the re-announced presence outlives the closed tab', async () => {
    expect(await tabStateAfterClose([], reannounced)).toBe(true);
  });

  test('a tab that announced once still leaves nothing behind', async () => {
    expect(
      await tabStateAfterClose(
        [createAwarenessOwnershipExtension()],
        [[1, { humanPresence: { currentDoc: 'one' } }]],
      ),
    ).toBe(false);
  });
});
