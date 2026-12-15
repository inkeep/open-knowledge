import {
  LOCAL_ENDPOINT_CLOSE_CODES,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import type { CloudServer } from '@inkeep/openknowledge-core/names';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test } from 'vitest';
import { cloudCollaborationAddress } from '@/lib/brain-scope';
import type { RelayedCollaborationSocketClass } from './clients';
import { createDesktopClients } from './desktop-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
  type StandInRelay,
} from './local-endpoint-stand-in.test-helper';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const COLLABORATION_ADDRESS = cloudCollaborationAddress(CLOUD_SERVER, BRAIN_ID);

function relayedSocketClass(endpoint: LocalEndpointStandIn): RelayedCollaborationSocketClass {
  const thisComputer = createDesktopClients({
    cloudServer: CLOUD_SERVER,
    ...endpoint.inputs,
  }).thisComputer;
  if (thisComputer === null) throw new Error('a desktop window’s clients include this computer');
  return thisComputer.relayedCollaborationSocket;
}

function relayedTo(endpoint: LocalEndpointStandIn): StandInRelay[] {
  const relays: StandInRelay[] = [];
  endpoint.answerRelay((relay) => relays.push(relay));
  return relays;
}

function observed(socket: InstanceType<RelayedCollaborationSocketClass>): object[] {
  const log: object[] = [];
  socket.addEventListener('open', () => log.push({ type: 'open', readyState: socket.readyState }));
  socket.addEventListener('message', (event) =>
    log.push({ type: 'message', data: (event as MessageEvent).data }),
  );
  socket.addEventListener('error', () => log.push({ type: 'error' }));
  socket.addEventListener('close', (event) => {
    const { code, reason, wasClean } = event as CloseEvent;
    log.push({ type: 'close', code, reason, wasClean, readyState: socket.readyState });
  });
  return log;
}

const drained = () => new Promise<void>((resolve) => setImmediate(resolve));

async function openedRelay(): Promise<{
  readonly Socket: RelayedCollaborationSocketClass;
  readonly socket: InstanceType<RelayedCollaborationSocketClass>;
  readonly log: object[];
  readonly relay: StandInRelay;
  readonly endpoint: LocalEndpointStandIn;
}> {
  const endpoint = createLocalEndpointStandIn();
  endpoint.serve();
  const relays = relayedTo(endpoint);
  const Socket = relayedSocketClass(endpoint);
  const socket = new Socket(COLLABORATION_ADDRESS);
  const log = observed(socket);
  await expect.poll(() => relays.length).toBe(1);
  const [relay] = relays;
  if (relay === undefined) throw new Error('the relay answered no socket');
  return { Socket, socket, log, relay, endpoint };
}

describe('a desktop window’s relayed collaboration socket', () => {
  test('asks the endpoint for the brain’s collaboration path with its relay subprotocols', async () => {
    const { relay, endpoint } = await openedRelay();
    const served = endpoint.address;
    if (served === undefined) throw new Error('the stand-in serves an endpoint');

    expect({
      host: relay.url.host,
      protocol: relay.url.protocol,
      pathname: relay.url.pathname,
      protocols: relay.protocols,
    }).toEqual({
      host: new URL(served.origin).host,
      protocol: 'wss:',
      pathname: `/brains/${BRAIN_ID}/collab`,
      protocols: [...localEndpointSubprotocols(served.capability)],
    });
  });

  test('reports itself open only once the Cloud joins, then passes the Cloud’s frames on', async () => {
    const { Socket, socket, log, relay } = await openedRelay();

    await drained();
    expect(log).toEqual([]);
    expect(socket.readyState).toBe(Socket.CONNECTING);

    relay.join();
    await expect.poll(() => log).toEqual([{ type: 'open', readyState: Socket.OPEN }]);

    socket.binaryType = 'arraybuffer';
    relay.send('first from the Cloud');
    relay.send(Uint8Array.of(1, 2, 3));
    await expect.poll(() => log.length).toBe(3);
    const [, text, binary] = log as { type: string; data: unknown }[];
    expect(text).toEqual({ type: 'message', data: 'first from the Cloud' });
    expect(binary?.type).toBe('message');
    expect(binary?.data).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(binary?.data as ArrayBuffer)]).toEqual([1, 2, 3]);
  });

  test('sends what the page writes to the Cloud in order once it is open', async () => {
    const { socket, log, relay } = await openedRelay();
    relay.join();
    await expect.poll(() => log.length).toBe(1);

    socket.send('one');
    socket.send('two');

    await expect.poll(() => relay.received).toEqual(['one', 'two']);
  });

  test('never reports itself open when the relay fails before the Cloud joins', async () => {
    const { Socket, socket, log, relay } = await openedRelay();

    relay.closeFromEndpoint(LOCAL_ENDPOINT_CLOSE_CODES.upstreamFailed);

    await expect
      .poll(() => log)
      .toEqual([
        {
          type: 'close',
          code: LOCAL_ENDPOINT_CLOSE_CODES.upstreamFailed,
          reason: '',
          wasClean: true,
          readyState: Socket.CLOSED,
        },
      ]);
    expect(socket.readyState).toBe(Socket.CLOSED);
  });

  test('passes a Cloud close after the join to the page with its code and reason', async () => {
    const { Socket, log, relay } = await openedRelay();
    relay.join();
    await expect.poll(() => log.length).toBe(1);

    relay.closeFromCloud(4403, 'brain access changed');

    await expect
      .poll(() => log.at(-1))
      .toEqual({
        type: 'close',
        code: 4403,
        reason: 'brain access changed',
        wasClean: true,
        readyState: Socket.CLOSED,
      });
  });

  test('opens no socket while the background process is not available, and says the call was not sent', async () => {
    const endpoint = createLocalEndpointStandIn();
    endpoint.serve();
    const relays = relayedTo(endpoint);
    endpoint.becomeUnavailable();
    const Socket = relayedSocketClass(endpoint);

    let refusal: unknown;
    try {
      new Socket(COLLABORATION_ADDRESS);
    } catch (error) {
      refusal = error;
    }

    expect(classifyPublicApiError(refusal)).toMatchObject({ source: 'client', kind: 'internal' });
    await drained();
    expect(relays).toEqual([]);
  });
});
