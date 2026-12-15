import { WebSocketStatus } from '@hocuspocus/provider';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { refusedStatus } from '@/test-utils/brain-server-reads.test-helper';
import { setBrowserBrainId } from './brain-capabilities';
import { installClientFetchWrapper } from './client-fetch';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { startPageSessionAfresh } from './page-session.test-helper';
import { noteServerLost, offlineWithoutServer } from './server-reachability';

const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const CALLER_PATH = '/api/skills';
const locationBefore = `${location.pathname}${location.search}${location.hash}`;
const sessions: CollaborationSession[] = [];

interface HeldRequest {
  readonly url: string;
  readonly reply: PromiseWithResolvers<Response>;
}

function browserReportsGoingOffline() {
  window.dispatchEvent(new Event('offline'));
}

beforeEach(() => {
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(null);
  vi.spyOn(Navigator.prototype, 'onLine', 'get').mockReturnValue(false);
  noteServerLost();
});

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', locationBefore);
});

function brainPageWithHeldRequests(): HeldRequest[] {
  startPageSessionAfresh();
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  const held: HeldRequest[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL) => {
      const reply = Promise.withResolvers<Response>();
      held.push({ url: input instanceof Request ? input.url : String(input), reply });
      return reply.promise;
    }),
  );
  setBrowserBrainId(BRAIN_ID);
  installClientFetchWrapper();
  return held;
}

function sentBy(held: HeldRequest[], caller: boolean): HeldRequest[] {
  return held.filter((request) => request.url.endsWith(CALLER_PATH) === caller);
}

async function nthSent(held: HeldRequest[], caller: boolean, count: number): Promise<HeldRequest> {
  await expect.poll(() => sentBy(held, caller).length).toBe(count);
  const request = sentBy(held, caller)[count - 1];
  if (request === undefined) throw new Error('no request reached the network');
  return request;
}

function callerReachesNetwork(held: HeldRequest[], count: number): Promise<HeldRequest> {
  return nthSent(held, true, count);
}

function pageReachesNetwork(held: HeldRequest[], count: number): Promise<HeldRequest> {
  return nthSent(held, false, count);
}

async function pageRequestsOnceCallerReachesNetwork(held: HeldRequest[]): Promise<number> {
  const callers = sentBy(held, true).length;
  void window.fetch(CALLER_PATH).catch(() => {});
  await callerReachesNetwork(held, callers + 1);
  return sentBy(held, false).length;
}

async function refuseAndAwaitItsReading(request: HeldRequest, status: number): Promise<void> {
  const refusal = refusedStatus(status, 'SERVICE_UNAVAILABLE');
  request.reply.resolve(refusal);
  await expect.poll(() => refusal.bodyUsed).toBe(true);
}

function sessionOnSocketOpenedNow(): CollaborationSession {
  const session = new CollaborationSession('ws://127.0.0.1:1/collab', new CollaborationLifecycle());
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  session.websocket.emit('status', { status: WebSocketStatus.Connecting });
  return session;
}

test('an answer to a request sent before the browser reported going offline does not show the server answering now', async () => {
  const held = brainPageWithHeldRequests();

  const sentBefore = window.fetch(CALLER_PATH);
  const before = await callerReachesNetwork(held, 1);
  browserReportsGoingOffline();
  await pageReachesNetwork(held, 1);
  before.reply.resolve(Response.json({}));
  await sentBefore;
  expect(offlineWithoutServer(), 'a request sent before the report').toBe(true);

  const sentAfter = window.fetch(CALLER_PATH);
  const after = await callerReachesNetwork(held, 2);
  after.reply.resolve(Response.json({}));
  await sentAfter;
  expect(offlineWithoutServer(), 'a request sent after the report').toBe(false);
});

test('the page asks the server when the browser reports going offline, and its answer shows the server answering', async () => {
  const held = brainPageWithHeldRequests();

  browserReportsGoingOffline();
  const asked = await pageReachesNetwork(held, 1);
  expect(offlineWithoutServer(), 'before the server answers').toBe(true);

  asked.reply.resolve(Response.json({}));
  await expect
    .poll(() => offlineWithoutServer(), { message: 'after the server answers' })
    .toBe(false);
});

test('a frame on a socket opened before the browser reported going offline is not an answer, but asks the server again', async () => {
  const held = brainPageWithHeldRequests();
  const session = sessionOnSocketOpenedNow();

  browserReportsGoingOffline();
  const failed = await pageReachesNetwork(held, 1);
  failed.reply.reject(new TypeError('Failed to fetch'));

  await expect
    .poll(
      () => {
        session.websocket.emit('message', { data: '1' });
        return sentBy(held, false).length;
      },
      { message: 'frames on the earlier socket after the request failed' },
    )
    .toBe(2);
  expect(offlineWithoutServer(), 'a failed request and frames on the earlier socket').toBe(true);
  const askedAgain = await pageReachesNetwork(held, 2);

  askedAgain.reply.resolve(Response.json({}));
  await expect
    .poll(() => offlineWithoutServer(), { message: 'the answer to the page asking again' })
    .toBe(false);
});

test('frames ask the server one request at a time, and not again after it answers until the browser next reports going offline', async () => {
  const held = brainPageWithHeldRequests();
  const session = sessionOnSocketOpenedNow();

  browserReportsGoingOffline();
  const asked = await pageReachesNetwork(held, 1);
  session.websocket.emit('message', { data: '1' });
  session.websocket.emit('message', { data: '1' });
  expect(await pageRequestsOnceCallerReachesNetwork(held), 'frames while the page is asking').toBe(
    1,
  );

  await refuseAndAwaitItsReading(asked, 503);
  session.websocket.emit('message', { data: '1' });
  expect(await pageRequestsOnceCallerReachesNetwork(held), 'a frame after a refusal').toBe(1);
  expect(offlineWithoutServer(), 'after a refusal').toBe(true);

  browserReportsGoingOffline();
  await pageReachesNetwork(held, 2);

  session.websocket.emit('close', { event: { code: 1006, reason: '' } });
  session.websocket.emit('status', { status: WebSocketStatus.Connecting });
  session.websocket.emit('message', { data: '1' });
  expect(offlineWithoutServer(), 'a frame on a socket opened after the report').toBe(false);
});
