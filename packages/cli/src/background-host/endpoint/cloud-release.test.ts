import {
  CLOUD_RELEASE_PATH,
  cloudReleaseDocument,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  LOCAL_CLOUD_RELEASE_PATH,
  LocalCloudReleaseSchema,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { type EndpointAccount, type EndpointCloud, localEndpointCloud } from './cloud.ts';
import {
  type CloudCall,
  type CloudReply,
  type CloudStandIn,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import { type LocalEndpoint, startLocalEndpoint } from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import { openPageSession, type PageSession, UNSERVED_PATH } from './page-stand-in.test-helper.ts';

const APP_VERSION = '7.3.1';

const SIGNED_OUT: EndpointAccount = {
  apiToken: async () => ({ kind: 'sign-in-required' }),
  rejectToken: () => undefined,
  endRefusedSession: async () => undefined,
  signedInAccount: async () => ({ status: 'signed-out' }),
  onSignedInAccountChange: () => () => undefined,
  onAccountChange: () => () => undefined,
};

let cloud: CloudStandIn;
let endpoints: LocalEndpoint[];
let sessions: PageSession[];
let heldCallEnds: (() => void)[];
let endpointCloud: EndpointCloud | undefined;

beforeEach(async () => {
  cloud = await startCloudStandIn();
  endpoints = [];
  sessions = [];
  heldCallEnds = [];
});

afterEach(async () => {
  for (const end of heldCallEnds.splice(0)) end();
  for (const session of sessions.splice(0)) await session.close();
  for (const endpoint of endpoints.splice(0)) await endpoint.close();
  endpointCloud = undefined;
  await cloud.down();
});

async function pageOf(appVersion: string | undefined): Promise<PageSession> {
  endpointCloud = localEndpointCloud(
    { trustedOrigin: cloud.origin, frontDoor: SIGNED_OUT },
    { appVersion },
  );
  const endpoint = await startLocalEndpoint({
    event: () => undefined,
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    cloud: endpointCloud,
  });
  endpoints.push(endpoint);
  const session = await openPageSession(endpoint.value);
  sessions.push(session);
  return session;
}

function simulateOffline(enabled: boolean): void {
  if (endpointCloud === undefined) throw new Error('the endpoint has no Cloud part');
  endpointCloud.setSimulatedOffline(enabled);
}

const releaseReads = () => cloud.calls.filter((call) => call.target === CLOUD_RELEASE_PATH);

const recordWithFloor = (minAppVersion: string | null) =>
  JSON.stringify(cloudReleaseDocument('build-1', { migrationHashes: ['m1'] }, minAppVersion, 7));

async function verdictOf(page: PageSession) {
  const answer = await page.request({ path: LOCAL_CLOUD_RELEASE_PATH });
  expect(answer.status).toBe(200);
  expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
  return LocalCloudReleaseSchema.parse(JSON.parse(answer.body));
}

test('each ask is answered from a read of the Cloud’s release record made for it: outdated below the floor, current at or above it or with no floor, and asks made while a read is held wait for it and share it', async () => {
  let floor: string | null = '8.0.0';
  let held: CloudReply | undefined;
  cloud.answerApi((call: CloudCall, reply: CloudReply) => {
    if (call.target !== CLOUD_RELEASE_PATH) return reply.send(404, '{}');
    if (releaseReads().length === 1 && held === undefined) {
      held = reply;
      return;
    }
    reply.send(200, recordWithFloor(floor));
  });
  const page = await pageOf(APP_VERSION);

  const first = page.open({ path: LOCAL_CLOUD_RELEASE_PATH });
  await vi.waitFor(() => expect(held).toBeDefined());
  const second = page.open({ path: LOCAL_CLOUD_RELEASE_PATH });
  expect((await page.request({ path: UNSERVED_PATH })).status).toBe(404);
  held?.send(200, recordWithFloor(floor));
  const answers = await Promise.all(
    [first, second].map(async (call) => {
      const outcome = await call.outcome;
      if (outcome.kind !== 'ended') throw new Error(`the ask failed (${outcome.code})`);
      return LocalCloudReleaseSchema.parse(JSON.parse(outcome.body.toString('utf8')));
    }),
  );

  expect(answers).toEqual([
    { kind: 'outdated', appVersion: APP_VERSION, minAppVersion: '8.0.0' },
    { kind: 'outdated', appVersion: APP_VERSION, minAppVersion: '8.0.0' },
  ]);
  expect(releaseReads()).toHaveLength(1);
  const later = [];
  for (const next of [APP_VERSION, '7.0.0', null, '7.3.2']) {
    floor = next;
    later.push(await verdictOf(page));
  }
  expect(later).toEqual([
    { kind: 'current' },
    { kind: 'current' },
    { kind: 'current' },
    { kind: 'outdated', appVersion: APP_VERSION, minAppVersion: '7.3.2' },
  ]);
  expect(releaseReads()).toHaveLength(5);
});

test('with no one signed in, an ask while the Cloud cannot be reached is unavailable, and the next ask once it is back reads the record again', async () => {
  cloud.answerApi((_call, reply) => reply.send(200, recordWithFloor('9.0.0')));
  const page = await pageOf(APP_VERSION);
  await cloud.down();

  const whileDown = await verdictOf(page);
  await cloud.up();
  const onceBack = await verdictOf(page);

  expect(whileDown).toEqual({ kind: 'unavailable' });
  expect(onceBack).toEqual({ kind: 'outdated', appVersion: APP_VERSION, minAppVersion: '9.0.0' });
  expect(releaseReads()).toHaveLength(1);
});

test('a build with no release version is current without a read, even while the Cloud cannot be reached', async () => {
  const page = await pageOf(undefined);
  await cloud.down();

  expect(await verdictOf(page)).toEqual({ kind: 'current' });
});

test('a build with no release version is current without a read while Simulate Offline is on', async () => {
  cloud.answerApi((_call, reply) => reply.send(200, recordWithFloor('9.0.0')));
  const page = await pageOf(undefined);
  simulateOffline(true);

  expect(await verdictOf(page)).toEqual({ kind: 'current' });
  expect(releaseReads()).toEqual([]);
});

test('with Simulate Offline on the verdict is unavailable and no read is made, an ask whose read is in flight when it turns on answers unavailable though the Cloud then answers that read, and once it is off an ask reads the record again', async () => {
  let held: CloudReply | undefined;
  cloud.answerApi((call: CloudCall, reply: CloudReply) => {
    if (call.target !== CLOUD_RELEASE_PATH) return reply.send(404, '{}');
    if (releaseReads().length === 2 && held === undefined) {
      held = reply;
      return;
    }
    reply.send(200, recordWithFloor('8.0.0'));
  });
  const page = await pageOf(APP_VERSION);

  const before = await verdictOf(page);
  const inFlight = page.open({ path: LOCAL_CLOUD_RELEASE_PATH });
  heldCallEnds.push(() => inFlight.abort());
  await vi.waitFor(() => expect(held).toBeDefined());
  simulateOffline(true);
  held?.send(200, recordWithFloor('8.0.0'));
  const answered = await inFlight.outcome;
  const whileOn = await verdictOf(page);
  const readsWhileOn = releaseReads().length;
  simulateOffline(false);
  const onceOff = await verdictOf(page);

  const outdated = { kind: 'outdated', appVersion: APP_VERSION, minAppVersion: '8.0.0' };
  expect(before).toEqual(outdated);
  if (answered.kind !== 'ended') throw new Error(`the ask in flight failed (${answered.code})`);
  expect(LocalCloudReleaseSchema.parse(JSON.parse(answered.body.toString('utf8')))).toEqual({
    kind: 'unavailable',
  });
  expect(whileOn).toEqual({ kind: 'unavailable' });
  expect(readsWhileOn).toBe(2);
  expect(onceOff).toEqual(outdated);
  expect(releaseReads()).toHaveLength(3);
});
