import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import {
  LOCAL_ACCOUNT_PATH,
  LOCAL_BRAINS_PATH,
  LOCAL_CLOUD_SLIDE_SOURCE_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalAccountSchema,
} from '@inkeep/openknowledge-core/local-api';
import { BRAIN_INVALID_TOKEN_CHALLENGE } from '@inkeep/openknowledge-server/public-api-boundary';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { type EndpointAccount, type EndpointCloud, localEndpointCloud } from './cloud.ts';
import {
  type ArrivingCloudCall,
  type CloudReply,
  type CloudStandIn,
  startCloudStandIn,
} from './cloud-stand-in.test-helper.ts';
import { CONNECTION_IDLE_MS } from './forward.ts';
import {
  type DeleteThisComputersBrain,
  LOCAL_ENDPOINT_CLOSE_GRACE_MS,
  type LocalEndpoint,
  type LocalEndpointLogEvent,
  startLocalEndpoint,
} from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import {
  openPageSession,
  type PageSession,
  type StandInAnswer,
  type StandInRequest,
} from './page-stand-in.test-helper.ts';

const BEARER = `ok-test-bearer-${randomBytes(16).toString('hex')}`;
const APP_VERSION = '7.3.1';

const SIGNED_IN = {
  status: 'signed-in',
  accountId: 'usr_forwardtest',
  email: null,
  saved: true,
} as const;

function accountWith(overrides: Partial<EndpointAccount> = {}): EndpointAccount {
  return {
    apiToken: async () => ({
      kind: 'token',
      token: {
        accessToken: BEARER,
        expiresAt: Date.now() + 600_000,
        clientId: 'test-desktop',
        issuer: 'https://issuer.example',
      },
    }),
    rejectToken: () => undefined,
    endRefusedSession: async () => undefined,
    signedInAccount: async () => SIGNED_IN,
    onSignedInAccountChange: () => () => undefined,
    onAccountChange: () => () => undefined,
    ...overrides,
  };
}

let cloud: CloudStandIn;
let recorder: CloudStandIn;
let endpoint: LocalEndpoint | undefined;
let endpointCloud: EndpointCloud | undefined;
let events: LocalEndpointLogEvent[];
let sessions: PageSession[];
let heldCallEnds: (() => void)[];
let clock: number;

beforeEach(async () => {
  cloud = await startCloudStandIn();
  recorder = await startCloudStandIn();
  events = [];
  sessions = [];
  heldCallEnds = [];
  clock = Date.now();
});

afterEach(async () => {
  vi.useRealTimers();
  for (const end of heldCallEnds.splice(0)) end();
  for (const session of sessions.splice(0)) await session.close();
  await endpoint?.close();
  endpoint = undefined;
  endpointCloud = undefined;
  await cloud.down();
  await recorder.down();
});

async function pageThroughTheEndpoint(
  account = accountWith(),
  deleteBrain?: DeleteThisComputersBrain,
  onBrainDeleted?: (brainUrl: string) => void,
): Promise<PageSession> {
  endpointCloud = localEndpointCloud(
    { trustedOrigin: cloud.origin, frontDoor: account },
    {
      appVersion: APP_VERSION,
      now: () => clock,
      ...(onBrainDeleted && { onBrainDeleted }),
    },
  );
  endpoint = await startLocalEndpoint({
    event: (fields) => events.push(fields),
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    cloud: endpointCloud,
    ...(deleteBrain && { deleteBrain }),
  });
  const session = await openPageSession(endpoint.value);
  sessions.push(session);
  return session;
}

function byContent(lines: readonly LocalEndpointLogEvent[]): LocalEndpointLogEvent[] {
  return [...lines].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function simulateOffline(enabled: boolean): void {
  if (endpointCloud === undefined) throw new Error('the endpoint has no Cloud part');
  endpointCloud.setSimulatedOffline(enabled);
}

const answerJson =
  (status: number, body: string, headers: Record<string, string> = {}) =>
  (_call: unknown, reply: CloudReply) =>
    reply.send(status, body, { 'content-type': 'application/json', ...headers });

const ownState = (answer: StandInAnswer) => ({
  status: answer.status,
  state: answer.headers[LOCAL_ENDPOINT_STATE_HEADER],
  grant: answer.headers['access-control-allow-origin'],
  exposed: answer.headers['access-control-expose-headers'],
});

describe('where an admitted request goes', () => {
  test('the Cloud’s personal settings and saved-theme paths answer 404 without reaching the Cloud', async () => {
    cloud.answerApi(answerJson(200, '{}'));
    const page = await pageThroughTheEndpoint();

    const settings = await page.request({
      method: 'PATCH',
      path: '/v1/me/settings',
      body: '{"set":{"appearance.language":"es"}}',
    });
    const theme = await page.request({ path: '/v1/me/settings/themes/saved-ocean' });

    expect([settings.status, theme.status]).toEqual([404, 404]);
    expect(cloud.calls).toEqual([]);

    const forwarded = await page.request({ path: '/v1/me' });
    expect(forwarded.status).toBe(200);
    expect(cloud.calls.map(({ target }) => target)).toEqual(['/v1/me']);
  });

  test('an operation of the contract reaches the Cloud with the account’s bearer, and the Cloud’s answer comes back with the endpoint’s grant', async () => {
    cloud.answerApi(answerJson(200, '{"userId":"usr_forwardtest"}', { 'x-request-id': 'req-1' }));
    const page = await pageThroughTheEndpoint();

    const answer = await page.request({ path: '/v1/me?fields=all' });

    expect(answer.status).toBe(200);
    expect(answer.body).toBe('{"userId":"usr_forwardtest"}');
    expect(answer.headers['x-request-id']).toBe('req-1');
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(answer.headers['access-control-expose-headers']).toBe('*');
    expect(cloud.calls.map(({ method, target }) => ({ method, target }))).toEqual([
      { method: 'GET', target: '/v1/me?fields=all' },
    ]);
    expect(cloud.calls[0]?.headers.authorization).toBe(`Bearer ${BEARER}`);
  });

  test('the account read is served, and a path under /v1/local/, a path outside /v1 that is neither published upload route, a /v1 path outside the contract and a preflight are answered by the endpoint while the Cloud receives none of them', async () => {
    const page = await pageThroughTheEndpoint();
    const brainId = randomUUID();

    const account = await page.request({ path: LOCAL_ACCOUNT_PATH });
    const refused = [
      await page.request({ path: '/v1/local/nothing-serves-this' }),
      await page.request({ path: '/elsewhere' }),
      await page.request({ method: 'POST', path: '/v1/me/deletion', body: '{}' }),
    ];
    const preflight = await page.request({
      method: 'OPTIONS',
      path: '/v1/me',
      headers: {
        [LOCAL_ENDPOINT_CAPABILITY_HEADER]: undefined,
        'access-control-request-method': 'GET',
      },
    });
    expect(cloud.calls).toEqual([]);
    await page.request({ path: `/v1/workspaces/acme/brains/${brainId}/settings` });

    expect(account.status).toBe(200);
    expect(LocalAccountSchema.parse(JSON.parse(account.body))).toMatchObject({
      kind: 'signed_in',
    });
    expect(refused.map(({ status }) => status)).toEqual([404, 404, 404]);
    expect(preflight.status).toBe(204);
    expect(cloud.calls.map(({ target }) => target)).toEqual([
      `/v1/workspaces/acme/brains/${brainId}/settings`,
    ]);
  });

  test('a part upload reaches the Cloud under the same path with the account’s bearer, and the import routes and a part upload under another method or another mount are answered 404 by the endpoint while the Cloud receives none of them', async () => {
    cloud.answerApi(answerJson(200, '{}'));
    const page = await pageThroughTheEndpoint();
    const brainId = randomUUID();
    const uploadId = randomUUID();
    const importId = randomUUID();

    const refused = [
      await page.request({
        method: 'PUT',
        path: `/v1/brains/${brainId}/imports/${importId}`,
        body: '{}',
      }),
      await page.request({
        method: 'PUT',
        path: `/v1/brains/${brainId}/imports/${importId}/batches/1`,
        body: '{}',
      }),
      await page.request({
        method: 'PUT',
        path: `/v1/brains/${brainId}/imports/${importId}/asset`,
        body: 'x',
      }),
      await page.request({ path: `/v1/brains/${brainId}/uploads/${uploadId}/parts/1` }),
      await page.request({
        method: 'PUT',
        path: `/brains/${brainId}/api/uploads/${uploadId}/parts/1`,
        body: 'x',
      }),
    ];
    expect(cloud.calls).toEqual([]);
    const part = await page.request({
      method: 'PUT',
      path: `/v1/brains/${brainId}/uploads/${uploadId}/parts/1`,
      body: 'part',
    });

    expect(refused.map(ownState)).toEqual(
      refused.map(() => ({
        status: 404,
        state: undefined,
        grant: 'ok-app://localhost',
        exposed: '*',
      })),
    );
    expect(part.status).toBe(200);
    expect(
      cloud.calls.map(({ method, target, headers }) => ({
        method,
        target,
        bearer: headers.authorization,
      })),
    ).toEqual([
      {
        method: 'PUT',
        target: `/v1/brains/${brainId}/uploads/${uploadId}/parts/1`,
        bearer: `Bearer ${BEARER}`,
      },
    ]);
  });

  test('a target that names another server stays a path on the Cloud’s origin, is answered 404, and reaches neither server', async () => {
    const page = await pageThroughTheEndpoint();
    const elsewhere = new URL(recorder.origin);

    const answer = await page.request({ path: `//${elsewhere.host}/v1/me` });
    await page.request({ path: '/v1/me' });
    await fetch(`${recorder.origin}/v1/me`);

    expect(answer.status).toBe(404);
    expect(cloud.calls.map(({ target }) => target)).toEqual(['/v1/me']);
    expect(recorder.calls.map(({ headers }) => headers.authorization)).toEqual([undefined]);
  });
});

describe('the headers of a forwarded call', () => {
  test('the endpoint evaluates If-Match for the local account and passes it through to Cloud resources', async () => {
    const page = await pageThroughTheEndpoint();
    const headers = { 'if-match': '"current"' };
    const account = await page.request({ path: LOCAL_ACCOUNT_PATH, headers });
    expect(account.status).toBe(412);
    expect(JSON.parse(account.body)).toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(account.headers['access-control-allow-origin']).toBe('ok-app://localhost');

    cloud.answerApi(answerJson(200, '{}', { etag: '"current"' }));
    for (const path of ['/v1/me', `/v1/brains/${randomUUID()}/settings`]) {
      const answer = await page.request({ path, headers });
      expect(answer.status).toBe(200);
      expect(answer.headers.etag).toBe('"current"');
    }
    expect(cloud.calls.map((call) => call.headers['if-match'])).toEqual(['"current"', '"current"']);
  });

  test('going out it loses what belongs to the page and its connection, and gains the bearer and the app’s version; the rest arrives as sent', async () => {
    const page = await pageThroughTheEndpoint();
    const sent: StandInRequest = {
      method: 'POST',
      path: `/v1/brains/${randomUUID()}/comments`,
      body: '{"body":"hi"}',
      headers: {
        'content-type': 'application/json',
        referer: 'ok-app://localhost/brains/one',
        'sec-fetch-mode': 'cors',
        'sec-fetch-site': 'cross-site',
        'sec-ch-ua-platform': '"macOS"',
        'user-agent': 'Mozilla/5.0 (Macintosh) OpenKnowledge/7.3.1',
        'openknowledge-client-protocol': '3',
        'openknowledge-client-runtime': '7.3.0',
        'openknowledge-connection-type': 'desktop',
        'openknowledge-cloud-app-version': '7.3.0',
        'openknowledge-expected-principal-id': 'usr_forwardtest',
        'idempotency-key': 'one-change',
      },
    };

    await page.request(sent);

    const received = cloud.calls[0];
    expect(received?.headerNames).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(origin|referer|sec-.*|:.*)$/)]),
    );
    expect(received?.headerNames).not.toContain(LOCAL_ENDPOINT_CAPABILITY_HEADER);
    expect(received?.headers.host).toBe(new URL(cloud.origin).host);
    expect(received?.headers).toMatchObject({
      authorization: `Bearer ${BEARER}`,
      'openknowledge-cloud-app-version': APP_VERSION,
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (Macintosh) OpenKnowledge/7.3.1',
      'openknowledge-client-protocol': '3',
      'openknowledge-client-runtime': '7.3.0',
      'openknowledge-connection-type': 'desktop',
      'openknowledge-expected-principal-id': 'usr_forwardtest',
      'idempotency-key': 'one-change',
    });
    expect(JSON.stringify(received?.headers)).not.toContain(endpoint?.value.capability);
  });

  test('coming back the Cloud’s own CORS headers give way to the endpoint’s grant, its origin policies are removed, nothing may be stored, and the rest arrives', async () => {
    cloud.answerApi(
      answerJson(409, '{"code":"CONFLICT"}', {
        'access-control-expose-headers': 'openknowledge-min-app-version',
        'access-control-allow-origin': 'https://cloud.example',
        'openknowledge-min-app-version': '8.0.0',
        'openknowledge-auth-error': 'principal_mismatch',
        'cache-control': 'private, max-age=60',
        'alt-svc': 'h3=":443"; ma=86400',
        nel: '{"report_to":"cf-nel","max_age":604800}',
        'report-to':
          '{"group":"cf-nel","max_age":604800,"endpoints":[{"url":"https://nel.example"}]}',
        etag: '"v1"',
      }),
    );
    const page = await pageThroughTheEndpoint();

    const answer = await page.request({
      method: 'PATCH',
      path: `/v1/brains/${randomUUID()}/settings`,
      body: '{}',
    });

    expect(answer.status).toBe(409);
    expect(answer.body).toBe('{"code":"CONFLICT"}');
    const headers: IncomingHttpHeaders = answer.headers;
    expect(headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(headers['access-control-expose-headers']).toBe('*');
    expect(headers['cache-control']).toBe('no-store');
    expect(headers).toMatchObject({
      'openknowledge-min-app-version': '8.0.0',
      'openknowledge-auth-error': 'principal_mismatch',
      etag: '"v1"',
    });
    for (const dropped of ['alt-svc', 'nel', 'report-to', 'connection', 'keep-alive'])
      expect(headers[dropped]).toBeUndefined();
  });
});

describe('the bodies of a forwarded call', () => {
  test('bytes a parse and re-serialise would change arrive unchanged in each direction', async () => {
    const sent = '{ "b" : 1.0,"a":[2,\n 3], "e": "\\u00e9" }';
    const answered = Buffer.from('{"z":  "\\u00e9" ,"y":1e2}\n', 'utf8');
    cloud.answerApi((_call, reply) =>
      reply.send(200, answered, { 'content-type': 'application/json' }),
    );
    const page = await pageThroughTheEndpoint();

    const call = page.open({
      method: 'PATCH',
      path: `/v1/brains/${randomUUID()}/settings`,
      body: sent,
    });

    expect(await call.outcome).toEqual({ kind: 'ended', body: answered });
    expect(cloud.calls[0]?.body.toString('utf8')).toBe(sent);
  });

  test('a part’s bytes, which are not text and span more than one frame, arrive at the Cloud unchanged with the digest, content type and length the page sent', async () => {
    const part = Buffer.concat([Buffer.from([0xff, 0xfe, 0x00, 0x80]), randomBytes(256 * 1024)]);
    const digest = createHash('sha256').update(part).digest('hex');
    cloud.answerApi(answerJson(200, '{"partNumber":1}'));
    const page = await pageThroughTheEndpoint();

    const answer = await page.request({
      method: 'PUT',
      path: `/v1/brains/${randomUUID()}/uploads/${randomUUID()}/parts/1`,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(part.byteLength),
        'openknowledge-sha256': digest,
      },
      body: part,
    });

    expect(answer.status).toBe(200);
    const [arrived] = cloud.calls;
    expect({
      digestOfTheBytes: createHash('sha256')
        .update(arrived?.body ?? '')
        .digest('hex'),
      bytes: arrived?.body.byteLength,
      digest: arrived?.headers['openknowledge-sha256'],
      type: arrived?.headers['content-type'],
      length: arrived?.headers['content-length'],
    }).toEqual({
      digestOfTheBytes: digest,
      bytes: part.byteLength,
      digest,
      type: 'application/octet-stream',
      length: String(part.byteLength),
    });
  });

  test('a part reaches the Cloud as the page sends it: its first bytes are at the Cloud before the page has sent the rest', async () => {
    const first = randomBytes(4 * 1024);
    const rest = randomBytes(4 * 1024);
    let arriving: ArrivingCloudCall | undefined;
    cloud.answerApiAsItArrives((call, reply) => {
      arriving = call;
      void call.whole.then(() => reply.send(200, '{"partNumber":1}'));
    });
    const page = await pageThroughTheEndpoint();

    const call = page.open({
      method: 'PUT',
      path: `/v1/brains/${randomUUID()}/uploads/${randomUUID()}/parts/1`,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(first.byteLength + rest.byteLength),
      },
      unfinishedBody: first,
    });
    heldCallEnds.push(() => call.abort());
    await vi.waitFor(() => expect(arriving?.received()).toEqual(first));
    call.finish(rest);

    expect(await call.outcome).toEqual({ kind: 'ended', body: Buffer.from('{"partNumber":1}') });
    expect(await arriving?.whole).toEqual(Buffer.concat([first, rest]));
  });

  test('an answer reaches the page as the Cloud writes it, part by part, and is not held whole', async () => {
    let reply: CloudReply | undefined;
    cloud.answerApi((_call, held) => {
      held.head(200, { 'content-type': 'application/json' });
      held.write('{"first":');
      reply = held;
    });
    const page = await pageThroughTheEndpoint();

    const call = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(call.received().toString('utf8')).toBe('{"first":'));
    reply?.write('true}');
    reply?.end();

    expect(await call.outcome).toEqual({ kind: 'ended', body: Buffer.from('{"first":true}') });
  });

  test('an answer the Cloud cuts mid-body fails at the page and never ends cleanly short', async () => {
    cloud.answerApi((_call, reply) => {
      reply.head(200, { 'content-type': 'application/json' });
      reply.write('{"cut":');
      setImmediate(() => reply.cut());
    });
    const page = await pageThroughTheEndpoint();

    const outcome = await page.open({ path: '/v1/me' }).outcome;

    expect(outcome.kind).toBe('failed');
  });

  test('a page that aborts its call ends the request to the Cloud', async () => {
    cloud.answerApi(() => undefined);
    const page = await pageThroughTheEndpoint();

    const call = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(cloud.calls).toHaveLength(1));
    call.abort();

    await expect(cloud.calls[0]?.closedBeforeAnswered).resolves.toBeUndefined();
    expect(events).toEqual([]);
  });
});

describe('the endpoint’s own answers to a forwarded call', () => {
  test.each([
    ['above the range', (reply: CloudReply) => reply.send(600, '{}')],
    ['below the range', (reply: CloudReply) => reply.raw('HTTP/1.1 000 Zero')],
  ])(
    'a Cloud status %s counts as no status: the page gets outcome_unknown, and the next call is still answered',
    async (_name, answerOutsideTheRange) => {
      let turn = 0;
      cloud.answerApi((_call, reply) => {
        turn += 1;
        if (turn === 1) answerOutsideTheRange(reply);
        else reply.send(200, '{"ok":true}');
      });
      const page = await pageThroughTheEndpoint();

      const odd = await page.request({ path: '/v1/me' });
      const next = await page.request({ path: '/v1/me' });

      expect(odd.status).toBe(504);
      expect(odd.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBe('outcome_unknown');
      expect(next.status).toBe(200);
      expect(next.body).toBe('{"ok":true}');
    },
  );

  test('a call the Cloud took and dropped with no status is answered outcome-unknown with a status, and logged by its state', async () => {
    cloud.answerApi((_call, reply) => reply.cut());
    const page = await pageThroughTheEndpoint();

    const answer = await page.request({ path: '/v1/me' });

    expect(ownState(answer)).toEqual({
      status: 504,
      state: 'outcome_unknown',
      grant: 'ok-app://localhost',
      exposed: '*',
    });
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'GATEWAY_TIMEOUT' });
    expect(events).toEqual([
      expect.objectContaining({ event: 'local-endpoint.answered', state: 'outcome_unknown' }),
    ]);
  });

  test('a call made while the Cloud cannot be reached is answered cloud-unreachable, and nothing reaches the Cloud', async () => {
    const page = await pageThroughTheEndpoint();
    await cloud.down();

    const answer = await page.request({ path: '/v1/me' });

    expect(ownState(answer)).toEqual({
      status: 503,
      state: 'cloud_unreachable',
      grant: 'ok-app://localhost',
      exposed: '*',
    });
    expect(answer.headers['retry-after']).toBeDefined();
    expect(cloud.calls).toEqual([]);
  });
});

describe('the connections to the Cloud', () => {
  test('a call soon after another reuses its connection, and one after an idle gap on the wall clock opens a new one', async () => {
    const page = await pageThroughTheEndpoint();

    await page.request({ path: '/v1/me' });
    await page.request({ path: '/v1/me' });
    clock += CONNECTION_IDLE_MS + 1;
    await page.request({ path: '/v1/me' });

    const [first, soon, afterTheGap] = cloud.calls.map(({ connection }) => connection);
    expect(soon).toBe(first);
    expect(afterTheGap).not.toBe(first);
  });

  test('a call after an idle gap on the wall clock opens a new connection while another call is still open, and the open call still ends whole', async () => {
    let open: CloudReply | undefined;
    cloud.answerApi((call, reply) => {
      if (call !== cloud.calls[0]) return reply.send(200, '{}');
      reply.head(200, { 'content-type': 'application/json' });
      reply.write('{"open":');
      open = reply;
    });
    const page = await pageThroughTheEndpoint();

    const across = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(across.received().toString('utf8')).toBe('{"open":'));
    await page.request({ path: '/v1/me' });
    clock += CONNECTION_IDLE_MS + 1;
    await page.request({ path: '/v1/me' });
    open?.write('true}');
    open?.end();

    const [, beforeTheGap, afterTheGap] = cloud.calls.map(({ connection }) => connection);
    expect(afterTheGap).not.toBe(beforeTheGap);
    expect(await across.outcome).toEqual({ kind: 'ended', body: Buffer.from('{"open":true}') });
  });

  test('once a call open across an idle gap on the wall clock ends, no connection idle since before the gap is reused', async () => {
    const held: CloudReply[] = [];
    cloud.answerApi((call, reply) => {
      if (call === cloud.calls[1] || call === cloud.calls[3]) return reply.send(200, '{}');
      reply.head(200, { 'content-type': 'application/json' });
      held.push(reply);
    });
    const page = await pageThroughTheEndpoint();

    const across = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(held).toHaveLength(1));
    await page.request({ path: '/v1/me' });
    clock += CONNECTION_IDLE_MS + 1;
    held[0]?.end();
    await across.outcome;
    const next = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(held).toHaveLength(2));
    await page.request({ path: '/v1/me' });
    held[1]?.end();
    await next.outcome;

    const [, beforeTheGap, , alongside] = cloud.calls.map(({ connection }) => connection);
    expect(alongside).not.toBe(beforeTheGap);
  });

  test('a call whose token arrives after an idle gap on the wall clock opens a new connection', async () => {
    const tokenRead = Promise.withResolvers<void>();
    const token = Promise.withResolvers<void>();
    let reads = 0;
    const account = accountWith();
    const page = await pageThroughTheEndpoint(
      accountWith({
        apiToken: async (...args) => {
          reads += 1;
          if (reads === 2) {
            tokenRead.resolve();
            await token.promise;
          }
          return account.apiToken(...args);
        },
      }),
    );

    await page.request({ path: '/v1/me' });
    const waiting = page.open({ path: '/v1/me' });
    await tokenRead.promise;
    clock += CONNECTION_IDLE_MS + 1;
    token.resolve();
    await waiting.outcome;

    const [beforeTheGap, afterTheGap] = cloud.calls.map(({ connection }) => connection);
    expect(afterTheGap).not.toBe(beforeTheGap);
  });

  test('a call resent after a refused token, once an idle gap on the wall clock passed while its new token was read, opens a new connection', async () => {
    const tokenRead = Promise.withResolvers<void>();
    const token = Promise.withResolvers<void>();
    let reads = 0;
    const account = accountWith();
    cloud.answerApi((call, reply) =>
      call === cloud.calls[0]
        ? reply.send(401, '{}', {
            'content-type': 'application/json',
            'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
          })
        : reply.send(200, '{}'),
    );
    const page = await pageThroughTheEndpoint(
      accountWith({
        apiToken: async (...args) => {
          reads += 1;
          if (reads === 2) {
            tokenRead.resolve();
            await token.promise;
          }
          return account.apiToken(...args);
        },
      }),
    );

    const resent = page.request({ path: '/v1/me' });
    await tokenRead.promise;
    clock += CONNECTION_IDLE_MS + 1;
    token.resolve();
    expect((await resent).status).toBe(200);

    const [refused, afterTheGap] = cloud.calls.map(({ connection }) => connection);
    expect(afterTheGap).not.toBe(refused);
  });

  test('a call sent on a connection an earlier call used, then dropped with no status, is answered outcome-unknown', async () => {
    cloud.answerApi((call, reply) =>
      call === cloud.calls[0] ? reply.send(200, '{}') : reply.cut(),
    );
    const page = await pageThroughTheEndpoint();

    await page.request({ path: '/v1/me' });
    const answer = await page.request({ path: '/v1/me' });

    const [first, reused] = cloud.calls.map(({ connection }) => connection);
    expect(reused).toBe(first);
    expect(ownState(answer)).toMatchObject({ status: 504, state: 'outcome_unknown' });
  });
});

describe('a forward in flight when the endpoint closes', () => {
  test('a slow local delete and a sent Cloud write both receive their unknown outcomes at the grace', async () => {
    cloud.answerApi(() => undefined);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    heldCallEnds.push(finish.resolve);
    const page = await pageThroughTheEndpoint(accountWith(), async () => {
      started.resolve();
      await finish.promise;
      return { kind: 'deleted', folder: null };
    });
    const deletion = page.open({
      method: 'DELETE',
      path: `${LOCAL_BRAINS_PATH}/${randomUUID()}?moveFolderToTrash=true`,
    });
    await started.promise;
    const write = page.open({
      method: 'POST',
      path: `/v1/brains/${randomUUID()}/comments`,
      body: '{}',
    });
    await vi.waitFor(() => expect(cloud.calls).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = endpoint?.close();
    await vi.advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS);
    vi.useRealTimers();

    expect(events).toContainEqual(expect.objectContaining({ state: 'outcome_unknown' }));
    expect((await write.head)[LOCAL_ENDPOINT_STATE_HEADER]).toBe('outcome_unknown');
    expect((await deletion.head)[':status']).toBe(504);
    expect((await deletion.outcome).kind).toBe('ended');
    expect(JSON.parse(deletion.received().toString('utf8'))).toMatchObject({
      code: 'WRITE_OUTCOME_UNKNOWN',
      message: expect.stringMatching(/brain list.*folder.*Trash/),
    });
    finish.resolve();
    await page.close();
    await closing;
    endpoint = undefined;
  });

  test('one sent with no status yet is answered outcome-unknown with a status before its connection is closed', async () => {
    cloud.answerApi(() => undefined);
    const page = await pageThroughTheEndpoint();
    const call = page.open({ path: '/v1/me' });
    await vi.waitFor(() => expect(cloud.calls).toHaveLength(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = endpoint?.close();
    await vi.advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS);
    vi.useRealTimers();
    await closing;
    endpoint = undefined;

    const head = await call.head;
    expect(head[':status']).toBe(504);
    expect(head[LOCAL_ENDPOINT_STATE_HEADER]).toBe('outcome_unknown');
    await expect(cloud.calls[0]?.closedBeforeAnswered).resolves.toBeUndefined();
  });

  test('one that has sent nothing is answered cloud-unreachable, and the Cloud receives nothing', async () => {
    const asked = Promise.withResolvers<void>();
    const page = await pageThroughTheEndpoint(
      accountWith({
        apiToken: () => {
          asked.resolve();
          return new Promise(() => {});
        },
      }),
    );
    const call = page.open({ path: '/v1/me' });
    await asked.promise;

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = endpoint?.close();
    await vi.advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS);
    vi.useRealTimers();
    await closing;
    endpoint = undefined;

    expect((await call.head)[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
    expect(cloud.calls).toEqual([]);
  });
});

describe('Simulate Offline', () => {
  test('while it is on, an operation of the contract, a part upload and a slide source read are each answered cloud-unreachable and none reaches the Cloud; before it is on and once it is off, each reaches the Cloud and its answer comes back', async () => {
    cloud.answerApi(answerJson(200, '{"ok":true}'));
    const page = await pageThroughTheEndpoint();
    const brainId = randomUUID();
    const uploadId = randomUUID();
    const kinds: StandInRequest[] = [
      { path: '/v1/me' },
      {
        method: 'PUT',
        path: `/v1/brains/${brainId}/uploads/${uploadId}/parts/1`,
        headers: { 'content-type': 'application/octet-stream' },
        body: randomBytes(1024),
      },
      {
        path: `${LOCAL_CLOUD_SLIDE_SOURCE_PATH}?${new URLSearchParams({ brainId, documentId: 'doc_deck' })}`,
      },
    ];
    const targets = [
      '/v1/me',
      `/v1/brains/${brainId}/uploads/${uploadId}/parts/1`,
      `/v1/brains/${brainId}/documents/doc_deck/slide-source`,
    ];
    const askEach = async () => {
      const answers: StandInAnswer[] = [];
      for (const kind of kinds) answers.push(await page.request(kind));
      return answers;
    };
    const passedOn = (answers: readonly StandInAnswer[]) =>
      answers.map(({ status, body }) => ({ status, body }));

    const before = await askEach();
    const reachedBefore = cloud.calls.map(({ target }) => target);
    simulateOffline(true);
    const whileOn = await askEach();
    const reachedWhileOn = cloud.calls.length - reachedBefore.length;
    simulateOffline(false);
    const onceOff = await askEach();

    expect(passedOn(before)).toEqual(targets.map(() => ({ status: 200, body: '{"ok":true}' })));
    expect(reachedBefore).toEqual(targets);
    expect(whileOn.map(ownState)).toEqual(
      targets.map(() => ({
        status: 503,
        state: 'cloud_unreachable',
        grant: 'ok-app://localhost',
        exposed: '*',
      })),
    );
    expect(reachedWhileOn).toBe(0);
    expect(events).toEqual(
      targets.map(() => ({
        event: 'local-endpoint.answered',
        state: 'cloud_unreachable',
        failure: 'simulated-offline',
      })),
    );
    expect(passedOn(onceOff)).toEqual(targets.map(() => ({ status: 200, body: '{"ok":true}' })));
    expect(cloud.calls.map(({ target }) => target)).toEqual([...targets, ...targets]);
  });

  test('a call the Cloud refused for its token is answered cloud-unreachable when it turns on while the renewed token is awaited', async () => {
    const renewalAsked = Promise.withResolvers<void>();
    let reads = 0;
    const account = accountWith();
    cloud.answerApi((_call, reply) =>
      reply.send(401, '{}', {
        'content-type': 'application/json',
        'www-authenticate': BRAIN_INVALID_TOKEN_CHALLENGE,
      }),
    );
    const page = await pageThroughTheEndpoint(
      accountWith({
        apiToken: (...args) => {
          reads += 1;
          if (reads === 1) return account.apiToken(...args);
          renewalAsked.resolve();
          return new Promise(() => {});
        },
      }),
    );

    const call = page.open({ path: '/v1/me' });
    heldCallEnds.push(() => call.abort());
    await renewalAsked.promise;
    expect(cloud.calls.map(({ target }) => target)).toEqual(['/v1/me']);
    simulateOffline(true);

    expect((await call.head)[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
  });
});

describe('a forward in flight when Simulate Offline turns on', () => {
  test('each is ended at once by its phase and its request to the Cloud ends: one that has sent nothing is answered cloud-unreachable, one sent with no status and a part still streaming its body are answered outcome-unknown, and one whose answer has begun is reset, never ending cleanly short', async () => {
    const tokenHeld = Promise.withResolvers<void>();
    let reads = 0;
    const account = accountWith();
    const part = randomBytes(4 * 1024);
    const partTarget = `/v1/brains/${randomUUID()}/uploads/${randomUUID()}/parts/1`;
    const arriving = new Map<string, ArrivingCloudCall>();
    cloud.answerApiAsItArrives((call, reply) => {
      arriving.set(call.target, call);
      if (call.target !== '/v1/me?phase=answering') return;
      reply.head(200, { 'content-type': 'application/json' });
      reply.write('{"first":');
    });
    const page = await pageThroughTheEndpoint(
      accountWith({
        apiToken: (...args) => {
          reads += 1;
          if (reads > 1) return account.apiToken(...args);
          tokenHeld.resolve();
          return new Promise(() => {});
        },
      }),
    );
    const open = (request: StandInRequest) => {
      const call = page.open(request);
      heldCallEnds.push(() => call.abort());
      return call;
    };
    const unsent = open({ path: '/v1/me?phase=unsent' });
    await tokenHeld.promise;
    const sent = open({ path: '/v1/me?phase=sent' });
    const answering = open({ path: '/v1/me?phase=answering' });
    const uploading = open({
      method: 'PUT',
      path: partTarget,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(part.byteLength * 2),
      },
      unfinishedBody: part,
    });
    await vi.waitFor(() => {
      expect(arriving.has('/v1/me?phase=sent')).toBe(true);
      expect(answering.received().toString('utf8')).toBe('{"first":');
      expect(arriving.get(partTarget)?.received()).toEqual(part);
    });

    const linesBefore = events.length;
    simulateOffline(true);
    expect(byContent(events.slice(linesBefore))).toEqual(
      byContent([
        {
          event: 'local-endpoint.answered',
          state: 'cloud_unreachable',
          failure: 'simulated-offline',
        },
        {
          event: 'local-endpoint.answered',
          state: 'outcome_unknown',
          failure: 'simulated-offline',
        },
        {
          event: 'local-endpoint.answered',
          state: 'outcome_unknown',
          failure: 'simulated-offline',
        },
      ]),
    );

    const ownHead = async (call: { readonly head: Promise<IncomingHttpHeaders> }) => {
      const head = await call.head;
      return { status: head[':status'], state: head[LOCAL_ENDPOINT_STATE_HEADER] };
    };
    expect.soft(await ownHead(unsent)).toEqual({ status: 503, state: 'cloud_unreachable' });
    expect.soft(await ownHead(sent)).toEqual({ status: 504, state: 'outcome_unknown' });
    expect.soft(await ownHead(uploading)).toEqual({ status: 504, state: 'outcome_unknown' });
    expect.soft((await answering.outcome).kind).toBe('failed');
    expect.soft(answering.received().toString('utf8')).toBe('{"first":');
    await vi.waitFor(() => expect(cloud.calls).toHaveLength(3));
    await Promise.all(cloud.calls.map((call) => call.closedBeforeAnswered));
    expect(cloud.calls.map(({ target }) => target).sort()).toEqual(
      ['/v1/me?phase=sent', '/v1/me?phase=answering', partTarget].sort(),
    );
  });
});

describe('a brain a window deletes', () => {
  const brainId = 'brn_01m9vht5hheccsq2g7kt50t2eb';
  const brainPath = `/v1/brains/${brainId}`;

  test.each([
    { method: 'DELETE', path: brainPath, status: 200, deleted: true },
    { method: 'DELETE', path: brainPath, status: 404, deleted: false },
    { method: 'DELETE', path: brainPath, status: 412, deleted: false },
    { method: 'DELETE', path: brainPath, status: 503, deleted: false },
    { method: 'GET', path: brainPath, status: 200, deleted: false },
    { method: 'PATCH', path: brainPath, status: 200, deleted: false },
    { method: 'DELETE', path: `${brainPath}/members/usr_other`, status: 200, deleted: false },
    { method: 'DELETE', path: '/v1/workspaces/wsp_acme', status: 200, deleted: false },
  ])(
    '$method $path answered $status reports the brain deleted: $deleted, and the window gets the same answer',
    async ({ method, path, status, deleted }) => {
      const body = JSON.stringify({ brainId });
      cloud.answerApi(answerJson(status, body, { 'x-request-id': 'req-1' }));
      const reported: string[] = [];
      const page = await pageThroughTheEndpoint(accountWith(), undefined, (brainUrl) =>
        reported.push(brainUrl),
      );
      const answer = await page.request({ method, path });
      expect(cloud.calls.map((call) => `${call.method} ${call.target}`)).toEqual([
        `${method} ${path}`,
      ]);
      expect(answer).toMatchObject({ status, body, headers: { 'x-request-id': 'req-1' } });
      expect(reported).toEqual(deleted ? [`${cloud.origin}/brains/${brainId}`] : []);
    },
  );

  test('a delete Cloud drops without a status reports nothing', async () => {
    cloud.answerApi((_call, reply) => reply.cut());
    const reported: string[] = [];
    const page = await pageThroughTheEndpoint(accountWith(), undefined, (brainUrl) =>
      reported.push(brainUrl),
    );
    const answer = await page.request({ method: 'DELETE', path: brainPath });
    expect(ownState(answer).state).toBe('outcome_unknown');
    expect(reported).toEqual([]);
  });
});
