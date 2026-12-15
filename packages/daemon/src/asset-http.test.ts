import { CLOUD_UPLOAD_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { type KnownUploadedAsset, partsDigest } from '@inkeep/openknowledge-core/uploads';
import { describe, expect, test } from 'vitest';
import {
  type AssetBodyReceiver,
  type AssetHttp,
  createAssetHttp,
  listedDocumentName,
  parseAssetListingRow,
  parseListedUpload,
  parseRetryAfter,
  transferTimeoutMs,
  type UploadCreateInput,
} from './asset-http.ts';
import {
  type AssetId,
  type AssetRecord,
  type CloudEtag,
  parseAssetId,
  parseSha256Hex,
  type RelPath,
  type Sha256Hex,
  sha256Bytes,
} from './asset-model.ts';
import type { DaemonLogger } from './logger.ts';
import { createAuthenticatedTransport, DaemonAuthenticationError } from './transport.ts';
import { uploadCreateBodyRefusal } from './upload-create-contract.test-helper.ts';

const BRAIN = 'http://cloud.test/projects/p1';
const ASSET_ID = parseAssetId('fc7eafdf-d0e5-425d-9597-baad8629afd4') as AssetId;
const BODY = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00, 0xc3, 0x28]);
const BODY_SHA = sha256Bytes(BODY);
const OTHER_SHA = parseSha256Hex(
  'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
) as Sha256Hex;
const NOW = Date.parse('Tue, 22 Sep 2026 21:00:00 GMT');

interface Sent {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

interface Logged {
  readonly level: 'info' | 'warn' | 'error';
  readonly entry: object;
}

function cloud(respond: () => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const logged: Logged[] = [];
  const log: DaemonLogger = {
    info: (entry) => logged.push({ level: 'info', entry }),
    warn: (entry) => logged.push({ level: 'warn', entry }),
    error: (entry) => logged.push({ level: 'error', entry }),
  };
  const http = createAssetHttp(
    BRAIN,
    async (url, init) => {
      sent.push({
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        body: init?.body,
        redirect: init?.redirect,
      });
      return uploadCreateBodyRefusal(url, init) ?? respond();
    },
    log,
    { channel: 'desktop_daemon' },
  );
  return { http, sent, logged };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });

const problemWith = (
  status: number,
  type: string,
  extensions: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  new Response(JSON.stringify({ type, title: 'refused', status, ...extensions }), {
    status,
    headers: { 'content-type': 'application/problem+json', ...headers },
  });

const problem = (status: number, type: string, headers: Record<string, string> = {}) =>
  problemWith(status, type, {}, headers);

const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const bare = (status: number, headers: Record<string, string> = {}) =>
  new Response('Cloud is busy', { status, headers });

const routeAbsent = () => new Response('Not found', { status: 404 });

const BRAIN_ACTION_CAUSES = {
  permission: { status: 403, code: 'INSUFFICIENT_ROLE' },
  superseded: { status: 403, code: 'BRAIN_ACTION_SUPERSEDED' },
  stale: { status: 503, code: 'BRAIN_ACTION_STALE' },
} as const;

const brainActionRefusal = (
  reason: 'credential' | 'permission' | 'superseded' | 'stale',
  headers: Record<string, string> = {},
) =>
  reason === 'credential'
    ? json(401, { defined: true, code: 'UNAUTHORIZED', message: 'Refused' }, headers)
    : json(
        BRAIN_ACTION_CAUSES[reason].status,
        {
          defined: true,
          code: BRAIN_ACTION_CAUSES[reason].code,
          message: 'Refused',
          data: { permission: 'can_edit' },
        },
        headers,
      );

const apiError = (status: number, code: string, data?: unknown) =>
  json(status, {
    defined: data !== undefined,
    code,
    message: code,
    ...(data === undefined ? {} : { data }),
  });

const uploadRefusal = (
  status: number,
  code: string,
  data?: Record<string, unknown>,
  headers: Record<string, string> = {},
) =>
  json(
    status,
    { defined: true, code, message: 'refused', ...(data === undefined ? {} : { data }) },
    headers,
  );

const UPLOADS = 'http://cloud.test/projects/p1/v1/brains/local/uploads';

const record = (path: string): AssetRecord => ({
  assetId: ASSET_ID,
  path: path as RelPath,
  sha256: BODY_SHA,
});

describe('parseRetryAfter', () => {
  test.each([
    ['delay-seconds', '168', 168_000],
    ['delay-seconds with surrounding space', ' 7 ', 7_000],
    ['zero seconds, raised to the floor', '0', 1_000],
    ['an IMF-fixdate 90 s ahead', 'Tue, 22 Sep 2026 21:01:30 GMT', 90_000],
    ['an RFC 850 date 90 s ahead', 'Tuesday, 22-Sep-26 21:01:30 GMT', 90_000],
    ['a date already past, raised to the floor', 'Tue, 22 Sep 2026 20:00:00 GMT', 1_000],
    ['an absent header, the bare busy gate default', null, 30_000],
    ['a word', 'soon', 30_000],
    ['a fractional number', '1.5', 30_000],
    ['a negative number', '-5', 30_000],
    ['an asctime date 90 s ahead, read as GMT', 'Tue Sep 22 21:01:30 2026', 90_000],
    ['a non-date ending in GMT', '2026-09-22 21:01:30 GMT', 30_000],
    ['an IMF-fixdate with a numeric zone', 'Tue, 22 Sep 2026 21:01:30 +0000', 30_000],
    ['a day of seconds, clamped to the ceiling', '86400', 900_000],
    ['a date a week out, clamped to the ceiling', 'Tue, 29 Sep 2026 21:00:00 GMT', 900_000],
  ])('%s', (_label, header, expected) => {
    expect(parseRetryAfter(header, NOW)).toBe(expected);
  });
});

describe('parseAssetListingRow', () => {
  const row = {
    kind: 'asset',
    id: 'fc7eafdf-d0e5-425d-9597-baad8629afd4',
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path: 'img/logo.png',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
    size: 9,
    contentType: 'image/png',
    assetClass: 'png',
    mediaKind: 'image',
    sha256: BODY_SHA,
    etag: null,
    executable: false,
    status: 'complete',
    assetReason: null,
  };
  const record = {
    assetId: 'fc7eafdf-d0e5-425d-9597-baad8629afd4',
    path: 'img/logo.png',
    sha256: BODY_SHA,
    byteLength: 9,
    executable: false,
    assetClass: 'png',
  };

  test('parses a complete asset into a record', () => {
    expect(parseAssetListingRow(row)).toEqual(record);
  });

  test('takes a prefixed asset id', () => {
    const id = resourceIdFromUuid('asset', 'fc7eafdf-d0e5-425d-9597-baad8629afd4');
    expect(parseAssetListingRow({ ...row, id })).toEqual({ ...record, assetId: id });
  });

  test('leaves the byte length out when the row carries no size', () => {
    const { size: _size, ...unsized } = row;
    const { byteLength: _byteLength, ...expected } = record;

    expect(parseAssetListingRow(unsized)).toEqual(expected);
  });

  test.each([
    ['a whole-file', `"sha256-${BODY_SHA}"`, row],
    ['a parts', `"sha256-parts-8388608-${'cd'.repeat(32)}"`, { ...row, sha256: null }],
    ['an opaque', '"version-42"', row],
  ])('keeps %s etag the row carries', (_label, etag, listed) => {
    expect(parseAssetListingRow({ ...listed, etag })).toEqual({
      ...record,
      sha256: listed.sha256,
      etag,
    });
  });

  test.each([
    ['an unquoted etag', `sha256-parts-8388608-${'cd'.repeat(32)}`],
    ['a weak etag', `W/"sha256-${BODY_SHA}"`],
    ['a null etag', null],
  ])('ignores %s and still parses the row', (_label, etag) => {
    expect(parseAssetListingRow({ ...row, sha256: null, etag })).toEqual({
      ...record,
      sha256: null,
    });
  });

  test.each([
    ['a row without an id', { ...row, id: undefined }],
    ['an uploading row', { ...row, status: 'uploading', sha256: null }],
    ['an incomplete row', { ...row, status: 'incomplete', sha256: null }],
    ['a row without a status', { ...row, status: undefined }],
    ['a row without a digest field', { ...row, sha256: undefined }],
    ['an uppercase digest', { ...row, sha256: BODY_SHA.toUpperCase() }],
    ['a document row', { kind: 'document', id: row.id, path: 'notes.md', status: 'complete' }],
    ['a path that climbs out of the folder', { ...row, path: '../logo.png' }],
    ['an absolute path', { ...row, path: '/img/logo.png' }],
    ['a path with an empty segment', { ...row, path: 'img//logo.png' }],
    ['a null row', null],
  ])('skips %s', (_label, raw) => {
    expect(parseAssetListingRow(raw)).toBeNull();
  });
});

describe('parseListedUpload', () => {
  const upload = (status: unknown, path: unknown = 'img/coming.png') => ({
    kind: 'asset',
    id: ASSET_ID,
    path,
    sha256: null,
    etag: null,
    status,
  });

  test.each([
    ['uploading', 'uploading'],
    ['incomplete', 'incomplete'],
  ])('parses an %s row by path as %s', (status, listed) => {
    expect(parseListedUpload(upload(status))).toEqual({
      path: 'img/coming.png',
      state: listed,
    });
  });

  test('holds a row in a status this version does not know as still uploading', () => {
    expect(parseListedUpload(upload('scanning'))).toEqual({
      path: 'img/coming.png',
      state: 'uploading',
    });
  });

  test.each([
    ['a complete asset row', { ...upload('complete'), sha256: BODY_SHA }],
    ['a status that is not a string', upload(1)],
    ['a missing status', upload(undefined)],
    ['an empty status', upload('')],
    ['a path that climbs out of the folder', upload('uploading', '../a.png')],
    ['a document row', { ...upload('uploading'), kind: 'document' }],
  ])('refuses %s', (_label, raw) => {
    expect(parseListedUpload(raw)).toBeNull();
  });
});

describe('listedDocumentName', () => {
  test.each([
    ['notes/plan.md', 'markdown', 'notes/plan'],
    ['deck.MDX', 'markdown', 'deck'],
    ['config.yaml', 'text', 'config.yaml'],
    ['plan.md', 'text', 'plan.md'],
    ['notes.ipynb', 'notebook', 'notes.ipynb'],
  ])('names %s of type %s as %s', (path, documentType, name) => {
    expect(listedDocumentName(path, documentType)).toBe(name);
  });

  test.each([
    ['a Markdown path without .md or .mdx', 'notes.txt', 'markdown'],
    ['an empty path', '', 'text'],
    ['a path that is not text', 7, 'text'],
  ])('names nothing for %s', (_label, path, documentType) => {
    expect(listedDocumentName(path, documentType)).toBeNull();
  });
});

function collected(): { readonly receive: AssetBodyReceiver; readonly bytes: () => Uint8Array } {
  const chunks: Uint8Array[] = [];
  return {
    receive: async (body) => {
      for await (const chunk of body) chunks.push(chunk);
    },
    bytes: () => new Uint8Array(Buffer.concat(chunks)),
  };
}

const drop: AssetBodyReceiver = async (body) => {
  for await (const _chunk of body);
};

function chunkedBody(chunks: readonly Uint8Array[], then?: Error): ReadableStream<Uint8Array> {
  let next = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[next++];
      if (chunk !== undefined) controller.enqueue(chunk);
      else if (then !== undefined) controller.error(then);
      else controller.close();
    },
  });
}

describe('fetchRecord', () => {
  const served = (etag: string | null) => () =>
    new Response(new Uint8Array(BODY), { status: 200, headers: etag ? { etag } : {} });

  test('GETs by path and keeps the listed ETag when the bytes match the listed digest', async () => {
    const { http, sent } = cloud(served(`"sha256-${OTHER_SHA}"`));
    const sink = collected();
    const listed = { ...record('photos/my café #1.png'), etag: '"revision-2"' as CloudEtag };

    const outcome = await http.fetchRecord(listed, sink.receive);

    expect(outcome).toEqual({
      kind: 'received',
      sha256: BODY_SHA,
      byteLength: BODY.byteLength,
      etag: listed.etag,
    });
    expect(sink.bytes()).toEqual(BODY);
    expect(sent.map(({ method, url }) => `${method} ${url}`)).toEqual([
      'GET http://cloud.test/projects/p1/v1/brains/local/assets/download?path=photos%2Fmy%20caf%C3%A9%20%231.png',
    ]);
  });

  test('a project named by its cloud ID downloads from the path download route of that brain, under its brain address', async () => {
    const projectId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const sent: string[] = [];
    const http = createAssetHttp(
      `https://cloud.test/brains/${projectId}`,
      async (url, init) => {
        sent.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response(new Uint8Array(BODY), { status: 200, headers: { etag: ETAG } });
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );

    await http.fetchRecord(record('img/logo.png'), drop);

    expect(sent).toEqual([
      `GET https://cloud.test/brains/${projectId}/v1/brains/${projectId}/assets/download?path=img%2Flogo.png`,
    ]);
  });

  test('the bearer credential the brain transport holds reaches the download request', async () => {
    const projectId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const projectUrl = `https://cloud.test/brains/${projectId}`;
    const sent: Headers[] = [];
    const transport = createAuthenticatedTransport(
      projectUrl,
      async () => ({ Authorization: 'Bearer daemon-token' }),
      async (_url, init) => {
        sent.push(new Headers(init?.headers));
        return new Response(new Uint8Array(BODY), { status: 200, headers: { etag: ETAG } });
      },
    );
    const http = createAssetHttp(projectUrl, transport.fetch, SILENT, {
      channel: 'desktop_daemon',
    });

    expect((await http.fetchRecord(record('img/logo.png'), drop)).kind).toBe('received');
    expect(sent.map((headers) => headers.get('authorization'))).toEqual(['Bearer daemon-token']);
  });

  test('sends the delivery header and refuses to follow redirects', async () => {
    const { http, sent } = cloud(served(`"sha256-${BODY_SHA}"`));

    await http.fetchRecord(record('logo.png'), drop);

    expect(sent[0]?.headers.get('openknowledge-asset-delivery')).toBe('bytes');
    expect(sent[0]?.redirect).toBe('manual');
  });

  test.each([
    ['a 301', 301],
    ['a 302', 302],
    ['a 303', 303],
    ['a 307', 307],
    ['a 308', 308],
  ])(
    '%s is a permanent contract error, not damage, and its Location is never logged',
    async (_label, status) => {
      const { http, logged } = cloud(
        () =>
          new Response(null, {
            status,
            headers: { location: 'https://files.openknowledgecontent.com/v1/secret-token' },
          }),
      );

      expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({
        kind: 'redirect-refused',
      });
      expect(logged).toEqual([
        { level: 'error', entry: { event: 'asset.http.redirect-refused', op: 'fetch', status } },
      ]);
      expect(JSON.stringify(logged)).not.toContain('secret-token');
    },
  );

  test('an opaque redirect (status 0, type opaqueredirect) is the same permanent contract error', async () => {
    const opaqueRedirect = {
      status: 0,
      type: 'opaqueredirect',
      ok: false,
      headers: new Headers(),
      body: null,
      bodyUsed: false,
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
      json: () => Promise.resolve(null),
    } as unknown as Response;
    const { http, logged } = cloud(() => opaqueRedirect);

    expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({ kind: 'redirect-refused' });
    expect(logged).toEqual([
      { level: 'error', entry: { event: 'asset.http.redirect-refused', op: 'fetch', status: 0 } },
    ]);
  });

  test('a body that matches its own ETag but not the record is a newer version, not damage', async () => {
    const { http } = cloud(served(`"sha256-${BODY_SHA}"`));

    expect(await http.fetchRecord({ ...record('logo.png'), sha256: OTHER_SHA }, drop)).toEqual({
      kind: 'newer',
      etag: ETAG,
    });
  });

  test('a parts digest is verified from chunks that straddle the part boundaries', async () => {
    const partSize = 4;
    const shas = [BODY.subarray(0, 4), BODY.subarray(4, 8), BODY.subarray(8)].map((part) =>
      sha256Bytes(part),
    );
    const partsEtag = `"sha256-parts-${partSize}-${(await partsDigest(shas, partSize)).value}"`;
    const chunks = [BODY.slice(0, 3), BODY.slice(3, 9)];
    const { http } = cloud(
      () => new Response(chunkedBody(chunks), { status: 200, headers: { etag: partsEtag } }),
    );
    const sink = collected();

    expect(await http.fetchRecord({ ...record('big.mov'), sha256: null }, sink.receive)).toEqual({
      kind: 'received',
      sha256: BODY_SHA,
      byteLength: BODY.byteLength,
      etag: partsEtag,
    });
    expect(sink.bytes()).toEqual(BODY);
  });

  test('a parts-digest record whose body does not match its parts ETag is damaged', async () => {
    const { http } = cloud(served(`"sha256-parts-4-${OTHER_SHA}"`));

    expect(await http.fetchRecord({ ...record('big.mov'), sha256: null }, drop)).toEqual({
      kind: 'damaged',
      sha256: BODY_SHA,
    });
  });

  test('a body that differs from its own ETag is damaged', async () => {
    const { http } = cloud(served(`"sha256-${OTHER_SHA}"`));

    expect(await http.fetchRecord({ ...record('logo.png'), sha256: OTHER_SHA }, drop)).toEqual({
      kind: 'damaged',
      sha256: BODY_SHA,
    });
  });

  test('a mismatched body with no ETag to vouch for it is damaged', async () => {
    const { http } = cloud(served(null));

    expect(await http.fetchRecord({ ...record('logo.png'), sha256: OTHER_SHA }, drop)).toEqual({
      kind: 'damaged',
      sha256: BODY_SHA,
    });
  });

  test('an empty body reaches the receiver as an empty stream and verifies', async () => {
    const empty = new Uint8Array(0);
    const { http } = cloud(() => new Response(null, { status: 200 }));
    let reached = false;

    expect(
      await http.fetchRecord(
        { ...record('empty.png'), sha256: sha256Bytes(empty) },
        async (body) => {
          reached = true;
          await drop(body);
        },
      ),
    ).toEqual({
      kind: 'received',
      sha256: sha256Bytes(empty),
      byteLength: 0,
      etag: `"sha256-${sha256Bytes(empty)}"`,
    });
    expect(reached).toBe(true);
  });

  test('reports the file-missing problem as a gone file without calling the receiver', async () => {
    const { http } = cloud(() => problem(404, 'urn:openknowledge:error:asset-not-found'));
    let reached = false;

    expect(
      await http.fetchRecord(record('logo.png'), async () => {
        reached = true;
      }),
    ).toEqual({ kind: 'gone' });
    expect(reached).toBe(false);
  });

  test.each([
    [
      'a 404 for a missing brain',
      () =>
        json(
          404,
          {
            defined: true,
            code: 'NOT_FOUND',
            message: 'Project not found',
            data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
          },
          { 'x-request-id': 'req-lost-brain' },
        ),
      { status: 404, problem: null, code: 'NOT_FOUND', requestId: 'req-lost-brain' },
    ],
    [
      'a 404 whose body is not JSON',
      routeAbsent,
      { status: 404, problem: null, code: null, requestId: null },
    ],
    [
      'the 400 a cloud revision from before the download routes answers the path form',
      () => json(400, { defined: false, code: 'BAD_REQUEST', message: 'Input validation failed' }),
      { status: 400 },
    ],
  ])('reads %s as recoverable and never as a gone file', async (_label, respond, read) => {
    const { http, logged } = cloud(respond);
    let reached = false;

    expect(
      await http.fetchRecord(record('logo.png'), async () => {
        reached = true;
      }),
    ).toEqual({ kind: 'transient' });
    expect(reached).toBe(false);
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.unexpected-status', op: 'fetch', ...read } },
    ]);
  });

  test.each([
    [500, { kind: 'transient' }],
    [503, { kind: 'transient' }],
  ])('maps %i to %o without calling the receiver', async (status, expected) => {
    const { http } = cloud(() => bare(status));
    let reached = false;

    expect(
      await http.fetchRecord(record('logo.png'), async () => {
        reached = true;
      }),
    ).toEqual(expected);
    expect(reached).toBe(false);
  });

  test('a 410 from a retired route is reported as an unexpected refusal and never as a gone file', async () => {
    const { http, logged } = cloud(() =>
      problem(410, 'urn:openknowledge:error:client-outdated', { 'cache-control': 'no-store' }),
    );

    expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({ kind: 'transient' });
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.unexpected-status', op: 'fetch', status: 410 } },
    ]);
  });

  test.each([
    [503, { 'retry-after': '15' }, 15_000],
    [429, { 'retry-after': '7' }, 7_000],
    [429, {}, 30_000],
  ])(
    'an overloaded brain answering %i with %o throttles the download for %i ms without calling the receiver',
    async (status, headers, retryAfterMs) => {
      const { http } = cloud(() => bare(status, headers));
      let reached = false;

      expect(
        await http.fetchRecord(record('logo.png'), async () => {
          reached = true;
        }),
      ).toEqual({ kind: 'throttled', retryAfterMs });
      expect(reached).toBe(false);
    },
  );

  test('a body cut off mid-stream is transient, and the receiver saw the cut', async () => {
    const terminated = new TypeError('terminated', {
      cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }),
    });
    const { http, logged } = cloud(
      () =>
        new Response(chunkedBody([BODY.slice(0, 4)], terminated), {
          status: 200,
          headers: { etag: ETAG },
        }),
    );
    const seen: unknown[] = [];

    const outcome = await http.fetchRecord(record('logo.png'), async (body) => {
      try {
        await drop(body);
      } catch (err) {
        seen.push(err);
        throw err;
      }
    });

    expect(outcome).toMatchObject({ kind: 'transient' });
    expect(seen).toEqual([terminated]);
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: expect.objectContaining({ event: 'asset.http.transient', op: 'fetch' }),
      },
    ]);
  });

  test('a receiver that cannot write rejects with its own error instead of reporting the cloud transient', async () => {
    const full = Object.assign(new Error('ENOSPC: no space left on device, write'), {
      code: 'ENOSPC',
    });
    const { http, logged } = cloud(served(ETAG));

    await expect(
      http.fetchRecord(record('logo.png'), async (body) => {
        for await (const _chunk of body) throw full;
      }),
    ).rejects.toBe(full);
    expect(logged).toEqual([]);
  });

  test('a record without a listed size takes its transfer deadline from the announced Content-Length', async () => {
    const asked: number[] = [];
    const http = createAssetHttp(
      BRAIN,
      async () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await new Promise((resolve) => setTimeout(resolve, 150));
              controller.enqueue(new Uint8Array(BODY));
              controller.close();
            },
          }),
          { status: 200, headers: { etag: ETAG, 'content-length': String(BODY.byteLength) } },
        ),
      SILENT,
      {
        channel: 'desktop_daemon',
        transferTimeoutMs: (bytes) => {
          asked.push(bytes);
          return bytes === BODY.byteLength ? 5_000 : 40;
        },
      },
    );

    expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({
      kind: 'received',
      sha256: BODY_SHA,
      byteLength: BODY.byteLength,
      etag: ETAG,
    });
    expect(asked).toEqual([CLOUD_UPLOAD_MAX_ASSET_BYTES, BODY.byteLength]);
  });

  test('a network failure is transient and marks the cloud unreachable', async () => {
    const { http, logged } = cloud(() => {
      throw new TypeError('fetch failed');
    });

    expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({
      kind: 'transient',
      unreachable: true,
    });
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: { event: 'asset.http.transient', op: 'fetch', error: 'TypeError', code: null },
      },
    ]);
  });

  test('a network failure logs the errno its cause chain carries', async () => {
    const { http, logged } = cloud(() => {
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    });

    expect(await http.fetchRecord(record('logo.png'), drop)).toEqual({
      kind: 'transient',
      unreachable: true,
    });
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: {
          event: 'asset.http.transient',
          op: 'fetch',
          error: 'TypeError',
          code: 'ECONNRESET',
        },
      },
    ]);
  });

  test('a caller abort rejects with the abort reason instead of reporting an outcome', async () => {
    const stop = new AbortController();
    const reason = new Error('daemon stopping');
    const { http } = cloud(() => {
      stop.abort(reason);
      throw new DOMException('aborted', 'AbortError');
    });

    await expect(http.fetchRecord(record('logo.png'), drop, stop.signal)).rejects.toBe(reason);
  });

  test('a caller abort while a 404 body is read rejects with the abort reason instead of an unexpected status', async () => {
    const stop = new AbortController();
    const reason = new Error('daemon stopping');
    const { http } = cloud(
      () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              stop.abort(reason);
              controller.error(new DOMException('aborted', 'AbortError'));
            },
          }),
          { status: 404, headers: { 'content-type': 'application/problem+json' } },
        ),
    );

    await expect(http.fetchRecord(record('logo.png'), drop, stop.signal)).rejects.toBe(reason);
  });
});

const KEY = 'a1b2c3d4-0000-4000-8000-000000000001';
const UPLOAD_ID = 'b2c3d4e5-0000-4000-8000-000000000002';
const ETAG = `"sha256-${BODY_SHA}"`;

const mint: UploadCreateInput = {
  name: 'logo.png',
  size: BODY.byteLength,
  contentType: 'image/png',
  sha256: BODY_SHA,
  idempotencyKey: KEY,
  target: { kind: 'mint', folder: 'img' },
};

const replaceInput: UploadCreateInput = {
  name: 'logo.png',
  size: BODY.byteLength,
  contentType: 'image/png',
  sha256: BODY_SHA,
  idempotencyKey: KEY,
  target: { kind: 'replace', assetId: ASSET_ID, ifMatch: `"sha256-${OTHER_SHA}"` as CloudEtag },
};

test.each(['rename', 'delete', 'create', 'part', 'complete'] as const)(
  '%s preserves a local admission failure instead of classifying it as a network failure',
  async (operation) => {
    const { http, sent, logged } = cloud(() => json(500, {}));
    const error = Object.assign(new Error('Synthetic policy read failed'), { code: 'EIO' });
    const assertAdmitted = () => {
      throw error;
    };
    const result =
      operation === 'rename'
        ? http.renamePath(
            'private.png' as RelPath,
            'renamed.png' as RelPath,
            undefined,
            undefined,
            assertAdmitted,
          )
        : operation === 'delete'
          ? http.deletePath('private.png' as RelPath, undefined, undefined, assertAdmitted)
          : operation === 'part'
            ? http.sendPart(UPLOAD_ID, 1, new Uint8Array(BODY), BODY_SHA, { assertAdmitted })
            : operation === 'complete'
              ? http.completeUpload(UPLOAD_ID, { assertAdmitted })
              : http.createUpload(mint, { assertAdmitted });
    await expect(result).rejects.toBe(error);
    expect(sent).toEqual([]);
    expect(logged).toEqual([]);
  },
);

const uploadedAsset = (
  path: string,
  fields: Partial<KnownUploadedAsset> = {},
): KnownUploadedAsset => ({
  kind: 'asset',
  id: ASSET_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  path,
  createdAt: '2026-09-22T21:00:00.000Z',
  updatedAt: '2026-09-22T21:00:00.000Z',
  size: BODY.byteLength,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image',
  sha256: BODY_SHA,
  etag: ETAG,
  executable: false,
  status: 'complete',
  assetReason: null,
  ...fields,
});

const existingFileBody = (asset: KnownUploadedAsset | null) => ({
  kind: 'existing_asset',
  asset,
  uploadId: null,
  requestId: null,
  pageUrl: null,
});

const createdBody = (overrides: Record<string, unknown> = {}) => ({
  kind: 'upload',
  id: UPLOAD_ID,
  brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
  status: 'uploading',
  reason: null,
  path: 'img/logo.png',
  name: 'logo.png',
  size: BODY.byteLength,
  mode: 'single',
  partSize: BODY.byteLength,
  partCount: 1,
  partsReceived: [],
  expiresAt: '2026-09-23T21:00:00.000Z',
  requestId: null,
  createdBy: { userId: 'usr-1', name: 'Ada', image: null, email: '' },
  createdAt: '2026-09-22T21:00:00.000Z',
  result: null,
  maxConcurrentParts: 2,
  pageUrl: null,
  ...overrides,
});

describe('createUpload', () => {
  test('POSTs the create to the brain /v1 uploads procedure with the idempotency key, the whole-file sha256 and the daemon channel', async () => {
    const { http, sent } = cloud(() => json(201, createdBody()));

    expect(await http.createUpload(mint)).toEqual({
      kind: 'created',
      plan: { uploadId: UPLOAD_ID, mode: 'single', partSize: BODY.byteLength, partCount: 1 },
      path: 'img/logo.png',
      maxConcurrentParts: 2,
    });
    const [request] = sent;
    expect(`${request?.method} ${request?.url}`).toBe(`POST ${UPLOADS}`);
    expect(JSON.parse(String(request?.body))).toEqual({
      target: { kind: 'new', name: 'logo.png', folder: 'img' },
      size: BODY.byteLength,
      contentType: 'image/png',
      sha256: BODY_SHA,
      channel: 'desktop_daemon',
      idempotencyKey: KEY,
    });
  });

  test('a file from a synced folder asks for exactly its name in its new target', async () => {
    const { http, sent } = cloud(() => json(201, createdBody()));

    expect(await http.createUpload({ ...mint, naming: 'exact' })).toMatchObject({
      kind: 'created',
    });

    expect(JSON.parse(String(sent[0]?.body))).toEqual({
      target: {
        kind: 'new',
        name: 'logo.png',
        folder: 'img',
        naming: 'exact',
      },
      size: BODY.byteLength,
      contentType: 'image/png',
      sha256: BODY_SHA,
      channel: 'desktop_daemon',
      idempotencyKey: KEY,
    });
  });

  test('a replace targets the asset with ifMatch from the settled ETag, and sends no name, placement or hash', async () => {
    const { http, sent } = cloud(() => json(201, createdBody()));

    expect(await http.createUpload(replaceInput)).toMatchObject({ kind: 'created' });

    expect(JSON.parse(String(sent[0]?.body))).toEqual({
      target: { kind: 'replace', assetId: ASSET_ID, ifMatch: `"sha256-${OTHER_SHA}"` },
      size: BODY.byteLength,
      contentType: 'image/png',
      channel: 'desktop_daemon',
      idempotencyKey: KEY,
    });
  });

  test('a brain named by its cloud ID gets its uploads procedure under that ID', async () => {
    const brainId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const sent: string[] = [];
    const http = createAssetHttp(
      `https://cloud.test/projects/${brainId}`,
      async (url, init) => {
        sent.push(`${init?.method} ${url}`);
        return json(201, createdBody());
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );

    await http.createUpload(mint);

    expect(sent).toEqual([
      `POST https://cloud.test/projects/${brainId}/v1/brains/${brainId}/uploads`,
    ]);
  });

  test('an existing-file answer settles on the file it nests without bytes', async () => {
    const { http } = cloud(() => json(201, existingFileBody(uploadedAsset('img/logo.png'))));

    expect(await http.createUpload(mint)).toEqual({
      kind: 'deduped',
      assetId: ASSET_ID,
      path: 'img/logo.png',
      etag: ETAG,
    });
  });

  test.each([
    ['an id that is not one path segment', { id: 'img/logo' }],
    ['a path that leaves the brain', { path: '../escape.png' }],
    ['no etag', { etag: null }],
  ])(
    'an existing-file answer whose asset has %s is a cloud contract break, logged and transient',
    async (_label, fields) => {
      const { http, logged } = cloud(() =>
        json(201, existingFileBody(uploadedAsset('img/logo.png', fields))),
      );

      expect(await http.createUpload(mint)).toEqual({ kind: 'transient' });
      expect(logged).toEqual([
        { level: 'error', entry: { event: 'asset.http.malformed-success', op: 'create' } },
      ]);
    },
  );

  test('an existing-file answer without its asset settles nothing', async () => {
    const { http } = cloud(() => json(201, existingFileBody(null)));

    expect(await http.createUpload(mint)).toEqual({ kind: 'transient' });
  });

  test('an existing-document answer to a file upload is a cloud contract break, logged and transient', async () => {
    const { http, logged } = cloud(() =>
      json(201, {
        kind: 'existing_document',
        document: {
          kind: 'document',
          id: 'doc_01jcx3r7m8e9fq2v5w6yz0fixt',
          brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
          path: 'img/logo.md',
          title: 'logo',
          documentType: 'markdown',
          size: BODY.byteLength,
          version: '1.1',
          executable: false,
          createdAt: '2026-09-22T21:00:00.000Z',
          updatedAt: '2026-09-22T21:00:00.000Z',
        },
        requestId: null,
        pageUrl: null,
      }),
    );

    expect(await http.createUpload(mint)).toEqual({ kind: 'transient' });
    expect(logged).toEqual([
      { level: 'error', entry: { event: 'asset.http.malformed-success', op: 'create' } },
    ]);
  });

  test('a 201 without a usable path is a cloud contract break, logged and transient', async () => {
    const { http, logged } = cloud(() => json(201, createdBody({ path: '../escape.png' })));

    expect(await http.createUpload(mint)).toEqual({ kind: 'transient' });
    expect(logged).toEqual([
      { level: 'error', entry: { event: 'asset.http.malformed-success', op: 'create' } },
    ]);
  });

  test.each([
    ['a refused name', () => uploadRefusal(409, 'ASSET_NAME_REFUSED'), { kind: 'name-refused' }],
    [
      'a name the cloud says is taken',
      () => uploadRefusal(409, 'ASSET_NAME_REFUSED', { nameReason: 'name_taken' }),
      { kind: 'name-taken' },
    ],
    [
      'a name at a reserved path',
      () => uploadRefusal(409, 'ASSET_NAME_REFUSED', { nameReason: 'reserved_path' }),
      { kind: 'reserved-path' },
    ],
    [
      'a name that differs from another file only by case',
      () =>
        uploadRefusal(409, 'ASSET_NAME_REFUSED', {
          nameReason: 'case_clash',
          clashesWith: 'img/Logo.png',
        }),
      { kind: 'name-clash', clashesWith: 'img/Logo.png' },
    ],
    ...(['name-taken', 'reserved-path', 'case-clash', 'a_reason_added_later'] as const).map(
      (nameReason) =>
        [
          `a name refused for ${nameReason}, a reason this daemon does not know`,
          () =>
            uploadRefusal(409, 'ASSET_NAME_REFUSED', {
              nameReason,
              clashesWith: 'img/Logo.png',
            }),
          { kind: 'name-refused' },
        ] as const,
    ),
    [
      'a new folder that would take a file name',
      () => uploadRefusal(409, 'NAME_COLLISION'),
      { kind: 'name-refused' },
    ],
    [
      'a file over the size limit',
      () => uploadRefusal(400, 'FILE_TOO_LARGE'),
      { kind: 'too-large' },
    ],
    [
      'a refused file type',
      () => uploadRefusal(415, 'UNSUPPORTED_ASSET_TYPE'),
      { kind: 'unsupported' },
    ],
    ['full storage', () => uploadRefusal(507, 'STORAGE_FULL'), { kind: 'storage-full' }],
    [
      'the project storage quota',
      () =>
        uploadRefusal(507, 'STORAGE_QUOTA_EXCEEDED', {
          limitBytes: 100_000_000_000,
          usedBytes: 99_999_999_000,
          requestedBytes: 5_000,
        }),
      { kind: 'over-quota', limitBytes: 100_000_000_000 },
    ],
    [
      'the project storage quota without the limit member',
      () => uploadRefusal(507, 'STORAGE_QUOTA_EXCEEDED'),
      { kind: 'over-quota', limitBytes: null },
    ],
    [
      'the workspace storage limit for files',
      () => uploadRefusal(507, 'STORAGE_LIMIT_REACHED'),
      { kind: 'storage-limit' },
    ],
    [
      'a replace target that is gone',
      () => uploadRefusal(404, 'NOT_FOUND', { resource: 'asset' }),
      { kind: 'record-gone' },
    ],
    [
      'a key reused with another body',
      () => uploadRefusal(409, 'IDEMPOTENCY_KEY_REUSED'),
      { kind: 'key-reused' },
    ],
    [
      'a stale replace with the current ETag in the parts grammar',
      () =>
        uploadRefusal(412, 'PRECONDITION_FAILED', {
          etag: `"sha256-parts-8388608-${OTHER_SHA}"`,
        }),
      { kind: 'stale', currentEtag: `"sha256-parts-8388608-${OTHER_SHA}"` },
    ],
    [
      'a stale replace with the current whole-file ETag',
      () => uploadRefusal(412, 'PRECONDITION_FAILED', { etag: ETAG }),
      { kind: 'stale', currentEtag: ETAG },
    ],
    [
      'the open-upload cap',
      () => uploadRefusal(429, 'TOO_MANY_REQUESTS', undefined, { 'retry-after': '30' }),
      { kind: 'throttled', retryAfterMs: 30_000 },
    ],
    [
      'a create still running',
      () =>
        uploadRefusal(
          409,
          'CONCURRENT_OPERATION',
          { retryAfterSeconds: 1 },
          { 'retry-after': '1' },
        ),
      { kind: 'throttled', retryAfterMs: 1_000 },
    ],
    [
      'the Worker request limit, which answers before the procedure',
      () =>
        problemWith(
          429,
          'urn:openknowledge:error:brain-busy',
          { retryAfterSeconds: 1 },
          { 'retry-after': '1' },
        ),
      { kind: 'throttled', retryAfterMs: 1_000 },
    ],
    ['a bare busy gate', () => bare(429), { kind: 'throttled', retryAfterMs: 30_000 }],
    [
      'a bare busy gate with Retry-After',
      () => bare(429, { 'retry-after': '7' }),
      { kind: 'throttled', retryAfterMs: 7_000 },
    ],
    ['a storage error', () => uploadRefusal(503, 'STORAGE_ERROR'), { kind: 'transient' }],
    [
      'an edit permission refusal, which holds the file as lost access',
      () => uploadRefusal(403, 'INSUFFICIENT_ROLE', { permission: 'can_edit' }),
      { kind: 'lost-access' },
    ],
    ['a bare 503', () => bare(503), { kind: 'transient' }],
    [
      'an unknown project, which the /v1 uploads family answers with its own 404',
      () => apiError(404, 'NOT_FOUND', { resource: 'brain' }),
      { kind: 'transient' },
    ],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.createUpload(mint)).toEqual(expected);
  });

  test('a refusal the daemon has no outcome for is logged with its problem type', async () => {
    const { http, logged } = cloud(() => uploadRefusal(503, 'STORAGE_ERROR'));

    expect(await http.createUpload(mint)).toEqual({ kind: 'transient' });
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: {
          event: 'asset.http.unexpected-status',
          op: 'create',
          status: 503,
          problem: 'urn:openknowledge:error:storage-error',
        },
      },
    ]);
  });

  test('reads the 404 of a Worker without the /v1 uploads family as unserved and logs it', async () => {
    const { http, logged } = cloud(routeAbsent);

    expect(await http.createUpload(mint)).toStrictEqual({ kind: 'unserved' });
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.uploads-unserved', op: 'create' } },
    ]);
  });

  test('a missing ifMatch refusal is a daemon bug: logged at error and treated as transient', async () => {
    const { http, logged } = cloud(() => uploadRefusal(428, 'PRECONDITION_REQUIRED'));

    expect(await http.createUpload(replaceInput)).toEqual({ kind: 'transient' });
    expect(logged).toEqual([
      { level: 'error', entry: { event: 'asset.http.precondition-required', op: 'create' } },
    ]);
  });
});

describe('sendPart', () => {
  test('PUTs the part bytes with their own sha256', async () => {
    const { http, sent } = cloud(() => json(200, { partNumber: 2, size: BODY.byteLength }));

    expect(await http.sendPart(UPLOAD_ID, 2, new Uint8Array(BODY), BODY_SHA)).toEqual({
      kind: 'received',
    });
    const [request] = sent;
    expect(`${request?.method} ${request?.url}`).toBe(
      `PUT http://cloud.test/projects/p1/v1/brains/local/uploads/${UPLOAD_ID}/parts/2`,
    );
    expect(request?.headers.get('openknowledge-sha256')).toBe(BODY_SHA);
    expect(request?.body).toEqual(BODY);
  });

  test.each([
    [
      '404 expired',
      () => problemWith(404, 'urn:openknowledge:error:upload-not-found', { reason: 'expired' }),
      { kind: 'ended', reason: 'expired' },
    ],
    [
      '404 with no reason, an upload taken over or never known',
      () => problem(404, 'urn:openknowledge:error:upload-not-found'),
      { kind: 'ended', reason: 'unknown' },
    ],
    [
      '404 discarded',
      () => problemWith(404, 'urn:openknowledge:error:upload-not-found', { reason: 'discarded' }),
      { kind: 'ended', reason: 'discarded' },
    ],
    [
      '404 discarded with the folder deleted in the cloud',
      () =>
        problemWith(404, 'urn:openknowledge:error:upload-not-found', {
          reason: 'discarded',
          discardCause: 'folder_delete',
        }),
      { kind: 'ended', reason: 'discarded', discardCause: 'folder_delete' },
    ],
    [
      '409 already complete',
      () =>
        problemWith(409, 'urn:openknowledge:error:upload-state-conflict', { state: 'complete' }),
      { kind: 'complete' },
    ],
    [
      '415 on part 1',
      () => problem(415, 'urn:openknowledge:error:unsupported-asset-type'),
      { kind: 'unsupported' },
    ],
    [
      '400 part size',
      () => problem(400, 'urn:openknowledge:error:part-size-mismatch'),
      { kind: 'rejected' },
    ],
    [
      '400 content mismatch in transit',
      () => problem(400, 'urn:openknowledge:error:content-mismatch'),
      { kind: 'transient' },
    ],
    [
      '403 not the uploader',
      () => problem(403, 'urn:openknowledge:error:forbidden'),
      { kind: 'not-uploader' },
    ],
    [
      '409 a second send of the same part',
      () => problem(409, 'urn:openknowledge:error:concurrent-operation', { 'retry-after': '31' }),
      { kind: 'throttled', retryAfterMs: 31_000 },
    ],
    [
      '429 a project at its request limit',
      () =>
        problemWith(
          429,
          'urn:openknowledge:error:brain-busy',
          { committed: false, reason: 'request_limit', retryAfterSeconds: 7 },
          { 'retry-after': '7' },
        ),
      { kind: 'throttled', retryAfterMs: 7_000 },
    ],
    [
      '503 an overloaded project',
      () =>
        problemWith(
          503,
          'urn:openknowledge:error:brain-busy',
          { committed: false, reason: 'overloaded', retryAfterSeconds: 9 },
          { 'retry-after': '9' },
        ),
      { kind: 'throttled', retryAfterMs: 9_000 },
    ],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.sendPart(UPLOAD_ID, 1, new Uint8Array(BODY), BODY_SHA)).toEqual(expected);
  });

  test('a part that outlives its transfer timeout is transient as unreachable, and the timeout derives from the part size', async () => {
    const asked: number[] = [];
    const http = createAssetHttp(
      BRAIN,
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        }),
      SILENT,
      {
        channel: 'desktop_daemon',
        transferTimeoutMs: (bytes) => {
          asked.push(bytes);
          return 20;
        },
      },
    );

    expect(await http.sendPart(UPLOAD_ID, 1, new Uint8Array(BODY), BODY_SHA)).toEqual({
      kind: 'transient',
      unreachable: true,
    });
    expect(asked).toEqual([BODY.byteLength]);
  });

  test('the default transfer timeout grants one part at the slowest supported uplink plus a grace', () => {
    expect(transferTimeoutMs(8 * 1024 * 1024)).toBe(80_000);
    expect(transferTimeoutMs(1)).toBe(13_000);
  });
});

describe('uploadStatus', () => {
  const status = (overrides: Record<string, unknown>) => () =>
    json(200, {
      id: UPLOAD_ID,
      brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
      status: 'uploading',
      reason: null,
      path: 'img/big.mov',
      name: 'big.mov',
      size: 3 * 8 * 1024 * 1024,
      mode: 'parts',
      partSize: 8 * 1024 * 1024,
      partCount: 3,
      partsReceived: [1, 3],
      expiresAt: '2026-09-23T21:00:00.000Z',
      requestId: null,
      createdBy: { userId: 'usr-1', name: 'Ada', image: null, email: '' },
      createdAt: '2026-09-22T21:00:00.000Z',
      result: null,
      ...overrides,
    });

  test.each([
    ['uploading', status({}), { kind: 'open', received: [1, 3] }],
    [
      'complete',
      status({
        status: 'complete',
        partsReceived: [1, 2, 3],
        result: {
          kind: 'asset',
          asset: uploadedAsset('img/big.mov', {
            sha256: 'a'.repeat(64),
            etag: `"sha256-${'a'.repeat(64)}"`,
          }),
          digest: { kind: 'sha256', value: 'a'.repeat(64) },
          storedEtag: `"sha256-${'a'.repeat(64)}"`,
          deduped: false,
          storedAssetReason: null,
        },
      }),
      { kind: 'complete' },
    ],
    [
      'incomplete after expiry',
      status({ status: 'incomplete', reason: 'expired' }),
      { kind: 'ended', reason: 'expired' },
    ],
    [
      'incomplete after a refused part 1',
      status({ status: 'incomplete', reason: 'failed' }),
      { kind: 'ended', reason: 'failed' },
    ],
    [
      'a state added after this daemon shipped, as an upload that ended',
      status({ status: 'paused' }),
      { kind: 'ended', reason: 'unknown' },
    ],
    [
      'incomplete for a reason added after this daemon shipped',
      status({ status: 'incomplete', reason: 'quota_reached' }),
      { kind: 'ended', reason: 'unknown' },
    ],
    [
      'never known or taken over (404 without a reason)',
      () => uploadRefusal(404, 'UPLOAD_NOT_FOUND'),
      { kind: 'ended', reason: 'unknown' },
    ],
    [
      'removed by a teammate (404 discarded, member_delete)',
      () =>
        uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
          uploadEnd: 'discarded',
          discardCause: 'member_delete',
        }),
      { kind: 'ended', reason: 'discarded', discardCause: 'member_delete' },
    ],
    [
      'its folder deleted (404 discarded, folder_delete)',
      () =>
        uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
          uploadEnd: 'discarded',
          discardCause: 'folder_delete',
        }),
      { kind: 'ended', reason: 'discarded', discardCause: 'folder_delete' },
    ],
    [
      'discarded by its uploader (404 discarded, uploader_discard)',
      () =>
        uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
          uploadEnd: 'discarded',
          discardCause: 'uploader_discard',
        }),
      { kind: 'ended', reason: 'discarded', discardCause: 'uploader_discard' },
    ],
    ...(
      ['upload_refused', 'replace_target_gone', 'folder_sync_release', 'skill_scope_lost'] as const
    ).map(
      (discardCause) =>
        [
          `discarded as ${discardCause}, which endCause sends as uploader_discard`,
          () =>
            uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
              uploadEnd: 'discarded',
              discardCause,
            }),
          { kind: 'ended', reason: 'discarded', discardCause },
        ] as const,
    ),
    ...(['a-cause-added-later', 'door-refused'] as const).map(
      (discardCause) =>
        [
          `discarded with the discardCause ${discardCause} this daemon does not know, by its endCause`,
          () =>
            uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
              uploadEnd: 'discarded',
              discardCause,
            }),
          { kind: 'ended', reason: 'discarded' },
        ] as const,
    ),
  ])('maps %s', async (_label, respond, expected) => {
    const { http, sent } = cloud(respond);

    expect(await http.uploadStatus(UPLOAD_ID)).toStrictEqual(expected);
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(`GET ${UPLOADS}/${UPLOAD_ID}`);
  });

  test('reads the 404 of a Worker without the /v1 uploads family as unserved and logs it', async () => {
    const { http, logged } = cloud(routeAbsent);

    expect(await http.uploadStatus(UPLOAD_ID)).toStrictEqual({ kind: 'unserved' });
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.uploads-unserved', op: 'status' } },
    ]);
  });
});

describe('completeUpload', () => {
  const PARTS_DIGEST = { kind: 'sha256_parts', value: OTHER_SHA, partSize: 8388608 } as const;
  const completedBody = (result: Record<string, unknown>) => ({
    id: UPLOAD_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    status: 'complete',
    reason: null,
    path: 'img/big.mov',
    name: 'big.mov',
    size: 3 * 8 * 1024 * 1024,
    mode: 'parts',
    partSize: 8 * 1024 * 1024,
    partCount: 3,
    partsReceived: [],
    expiresAt: '2026-09-23T21:00:00.000Z',
    requestId: null,
    createdBy: { userId: 'usr-1', name: 'Ada', image: null, email: '' },
    createdAt: '2026-09-22T21:00:00.000Z',
    result,
  });
  const fileResult = (asset: KnownUploadedAsset | null) => ({
    kind: 'asset',
    asset,
    digest: PARTS_DIGEST,
    storedEtag: '"stored-version-7"',
    deduped: false,
    storedAssetReason: null,
  });
  const storedAt = (path: string) =>
    uploadedAsset(path, {
      size: 3 * 8 * 1024 * 1024,
      sha256: null,
      etag: '"version-42"',
    });

  test('POSTs complete and returns the asset, its path, the ETag of the bytes this upload stored and the digest', async () => {
    const { http, sent } = cloud(() =>
      json(200, completedBody(fileResult(storedAt('img/big.mov')))),
    );

    expect(await http.completeUpload(UPLOAD_ID)).toEqual({
      kind: 'completed',
      assetId: ASSET_ID,
      path: 'img/big.mov',
      etag: '"stored-version-7"',
      digest: PARTS_DIGEST,
    });
    expect(`${sent[0]?.method} ${sent[0]?.url}`).toBe(`POST ${UPLOADS}/${UPLOAD_ID}/complete`);
  });

  test('a completed upload whose file has since moved reports where the file is now', async () => {
    const { http } = cloud(() => json(200, completedBody(fileResult(storedAt('clips/big.mov')))));

    expect(await http.completeUpload(UPLOAD_ID)).toMatchObject({
      kind: 'completed',
      assetId: ASSET_ID,
      path: 'clips/big.mov',
    });
  });

  test('a completion whose file is now in the trash reads as a discard the cloud reported without a cause, not a contract break', async () => {
    const { http, logged } = cloud(() => json(200, completedBody(fileResult(null))));

    expect(await http.completeUpload(UPLOAD_ID)).toEqual({ kind: 'ended', reason: 'discarded' });
    expect(logged).toEqual([]);
  });

  test.each([
    [
      'a document',
      {
        kind: 'document',
        document: {
          kind: 'document',
          id: 'doc_01jcx3r7m8e9fq2v5w6yz0fixt',
          brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
          path: 'img/big.md',
          title: 'big',
          documentType: 'markdown',
          size: 1,
          version: '1.1',
          executable: false,
          createdAt: '2026-09-22T21:00:00.000Z',
          updatedAt: '2026-09-22T21:00:00.000Z',
        },
        deduped: false,
      },
    ],
    ['an asset whose path leaves the brain', fileResult(storedAt('../escape.mov'))],
  ])(
    'a completion that reports %s is a cloud contract break, logged and transient',
    async (_label, result) => {
      const { http, logged } = cloud(() => json(200, completedBody(result)));

      expect(await http.completeUpload(UPLOAD_ID)).toEqual({ kind: 'transient' });
      expect(logged).toEqual([
        { level: 'error', entry: { event: 'asset.http.malformed-success', op: 'complete' } },
      ]);
    },
  );

  test.each([
    [
      'missing parts',
      () => uploadRefusal(409, 'UPLOAD_STATE_CONFLICT', { missingParts: [2] }),
      { kind: 'missing', parts: [2] },
    ],
    [
      'an abandoned upload',
      () => uploadRefusal(404, 'UPLOAD_NOT_FOUND', { uploadEnd: 'abandoned' }),
      { kind: 'ended', reason: 'abandoned' },
    ],
    [
      'an upload discarded by a teammate removing the entry',
      () =>
        uploadRefusal(404, 'UPLOAD_NOT_FOUND', {
          uploadEnd: 'discarded',
          discardCause: 'member_delete',
        }),
      { kind: 'ended', reason: 'discarded', discardCause: 'member_delete' },
    ],
    [
      'a total size or a declared sha256 that differs',
      () => uploadRefusal(400, 'CONTENT_MISMATCH'),
      { kind: 'content-mismatch' },
    ],
    [
      'a caller who is not the uploader',
      () => uploadRefusal(403, 'FORBIDDEN'),
      { kind: 'not-uploader' },
    ],
    [
      'a replace target that changed',
      () => uploadRefusal(412, 'PRECONDITION_FAILED', { etag: ETAG }),
      { kind: 'stale', currentEtag: ETAG },
    ],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.completeUpload(UPLOAD_ID)).toEqual(expected);
  });

  test('reads the 404 of a Worker without the /v1 uploads family as unserved and logs it', async () => {
    const { http, logged } = cloud(routeAbsent);

    expect(await http.completeUpload(UPLOAD_ID)).toStrictEqual({ kind: 'unserved' });
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.uploads-unserved', op: 'complete' } },
    ]);
  });
});

describe('endUpload', () => {
  const upload = (overrides: Record<string, unknown> = {}) => ({
    id: UPLOAD_ID,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    status: 'uploading',
    reason: null,
    path: 'img/big.mov',
    name: 'big.mov',
    size: 8,
    mode: 'single',
    partSize: 8,
    partCount: 1,
    partsReceived: [],
    expiresAt: '2026-09-23T21:00:00.000Z',
    requestId: null,
    createdBy: { userId: 'usr-1', name: 'Ada', image: null, email: '' },
    createdAt: '2026-09-22T21:00:00.000Z',
    result: null,
    ...overrides,
  });

  test.each([
    ['a discarded upload', () => json(200, upload()), { kind: 'ended' }],
    [
      'an upload already gone',
      () => uploadRefusal(404, 'UPLOAD_NOT_FOUND', { uploadEnd: 'discarded' }),
      { kind: 'ended' },
    ],
    [
      'an upload already complete',
      () => uploadRefusal(409, 'UPLOAD_STATE_CONFLICT', { state: 'complete' }),
      { kind: 'complete' },
    ],
  ])('discards with DELETE on the /v1 upload and maps %s', async (_label, respond, expected) => {
    const { http, sent } = cloud(respond);

    expect(await http.endUpload(UPLOAD_ID, 'discard')).toEqual(expected);
    expect(
      sent.map((request) => `${request.method} ${request.url} ${String(request.body)}`),
    ).toEqual([`DELETE ${UPLOADS}/${UPLOAD_ID} undefined`]);
  });

  test('reads the 404 of a Worker without the /v1 uploads family as unserved and logs it', async () => {
    const { http, logged } = cloud(routeAbsent);

    expect(await http.endUpload(UPLOAD_ID, 'discard')).toStrictEqual({ kind: 'unserved' });
    expect(logged).toEqual([
      { level: 'warn', entry: { event: 'asset.http.uploads-unserved', op: 'end' } },
    ]);
  });

  test('an abandon ends the upload without discarding it, so its entry stays as incomplete', async () => {
    const { http, sent } = cloud(() =>
      json(200, upload({ status: 'incomplete', reason: 'abandoned' })),
    );

    expect(await http.endUpload(UPLOAD_ID, 'abandon')).toEqual({ kind: 'ended' });
    expect(
      sent.map((request) => `${request.method} ${request.url} ${String(request.body)}`),
    ).toEqual([`POST ${UPLOADS}/${UPLOAD_ID}/end undefined`]);
  });
});

describe('the uploader guard on upload calls', () => {
  const EXPECTED = 'principal-of-the-uploader';
  const callerOf = (expectedPrincipal?: string) =>
    expectedPrincipal === undefined ? {} : { expectedPrincipal };
  const calls = {
    create: (http: AssetHttp, expectedPrincipal?: string) =>
      http.createUpload(mint, callerOf(expectedPrincipal)),
    part: (http: AssetHttp, expectedPrincipal?: string) =>
      http.sendPart(UPLOAD_ID, 1, new Uint8Array(BODY), BODY_SHA, callerOf(expectedPrincipal)),
    status: (http: AssetHttp, expectedPrincipal?: string) =>
      http.uploadStatus(UPLOAD_ID, callerOf(expectedPrincipal)),
    complete: (http: AssetHttp, expectedPrincipal?: string) =>
      http.completeUpload(UPLOAD_ID, callerOf(expectedPrincipal)),
    end: (http: AssetHttp, expectedPrincipal?: string) =>
      http.endUpload(UPLOAD_ID, 'discard', callerOf(expectedPrincipal)),
  } as const;
  test.each(Object.entries(calls))(
    '%s stops on a project permission refusal',
    async (label, send) => {
      const { http, sent } = cloud(() =>
        label === 'part'
          ? problem(403, 'urn:openknowledge:error:brain-action-permission')
          : brainActionRefusal('permission'),
      );
      expect(await send(http, EXPECTED)).toEqual({ kind: 'lost-access' });
      expect(sent).toHaveLength(1);
    },
  );

  test.each(Object.entries(calls))(
    '%s backs off a superseded project decision instead of holding access',
    async (label, send) => {
      const { http, sent, logged } = cloud(() =>
        label === 'part'
          ? problem(403, 'urn:openknowledge:error:brain-action-superseded')
          : brainActionRefusal('superseded'),
      );
      expect(await send(http, EXPECTED)).toEqual({ kind: 'throttled', retryAfterMs: 30_000 });
      expect(sent).toHaveLength(1);
      expect(logged).toContainEqual(
        expect.objectContaining({
          entry: expect.objectContaining({
            event: 'asset.http.backoff',
            status: 403,
            type: 'urn:openknowledge:error:brain-action-superseded',
          }),
        }),
      );
    },
  );

  test.each(Object.entries(calls))(
    '%s retains retry bookkeeping for a project credential refusal',
    async (label, send) => {
      const { http, logged } = cloud(() =>
        label === 'part'
          ? problem(401, 'urn:openknowledge:error:brain-action-credential')
          : brainActionRefusal('credential'),
      );
      await expect(send(http, EXPECTED)).resolves.toEqual({ kind: 'transient' });
      expect(logged).toContainEqual(
        expect.objectContaining({
          entry: expect.objectContaining({
            event: 'asset.http.access-refused',
            status: 401,
            type: 'urn:openknowledge:error:brain-action-credential',
          }),
        }),
      );
    },
  );

  test('a brain credential refusal invokes the existing transport sign-in notification', async () => {
    const authFailures: Error[] = [];
    const transport = createAuthenticatedTransport(
      BRAIN,
      async () => ({ Authorization: 'Bearer expired' }),
      async () => brainActionRefusal('credential'),
    );
    transport.onAuthFailure?.((error) => authFailures.push(error));
    const http = createAssetHttp(BRAIN, transport.fetch, SILENT, { channel: 'desktop_daemon' });
    await expect(http.createUpload(mint)).resolves.toEqual({ kind: 'transient' });
    expect(authFailures).toHaveLength(1);
    expect(authFailures[0]).toBeInstanceOf(DaemonAuthenticationError);
  });

  test.each(Object.entries(calls))(
    '%s honours Retry-After on stale project authority',
    async (label, send) => {
      const { http } = cloud(() =>
        label === 'part'
          ? problem(503, 'urn:openknowledge:error:brain-action-stale', { 'retry-after': '5' })
          : brainActionRefusal('stale', { 'retry-after': '5' }),
      );
      expect(await send(http, EXPECTED)).toEqual({ kind: 'throttled', retryAfterMs: 5_000 });
    },
  );

  const mismatchHeader = { 'openknowledge-auth-error': 'principal_mismatch' };
  const principalMismatch = (label: string) => () =>
    label === 'part'
      ? problem(409, 'urn:openknowledge:error:principal-mismatch', mismatchHeader)
      : json(
          409,
          {
            defined: true,
            code: 'PRINCIPAL_MISMATCH',
            message: 'This request was made for a different account.',
          },
          mismatchHeader,
        );

  test.each(Object.entries(calls))(
    '%s names the expected uploader on the request, and sends no such header without one',
    async (_label, send) => {
      const { http, sent } = cloud(() => new Response(null, { status: 503 }));

      await send(http, EXPECTED);
      await send(http);

      expect(
        sent.map((request) => request.headers.get('openknowledge-expected-principal-id')),
      ).toEqual([EXPECTED, null]);
    },
  );

  test.each(Object.entries(calls))(
    '%s answered 403 forbidden is refused as not the uploader',
    async (label, send) => {
      const { http } = cloud(() =>
        label === 'part'
          ? problem(403, 'urn:openknowledge:error:forbidden')
          : uploadRefusal(403, 'FORBIDDEN'),
      );

      expect(await send(http, EXPECTED)).toEqual({ kind: 'not-uploader' });
    },
  );

  test.each(Object.entries(calls))(
    '%s answered 409 for a principal mismatch is refused as a principal mismatch',
    async (label, send) => {
      const { http } = cloud(principalMismatch(label));

      expect(await send(http, EXPECTED)).toEqual({ kind: 'principal-mismatch' });
    },
  );

  test('a 409 without the principal-mismatch auth error is not taken for a refused uploader', async () => {
    const { http } = cloud(() => json(409, { error: 'principal_mismatch' }));

    expect(await calls.status(http, EXPECTED)).toEqual({ kind: 'transient' });
  });
});

describe('renamePath', () => {
  test('POSTs an asset-kind rename body', async () => {
    const { http, sent } = cloud(() =>
      json(200, { renamed: [], renamedAssets: [], rewrittenDocs: [] }),
    );

    expect(await http.renamePath('a.png' as RelPath, 'img/b.png' as RelPath)).toEqual({
      kind: 'renamed',
    });
    const [request] = sent;
    expect(`${request?.method} ${request?.url}`).toBe(
      'POST http://cloud.test/projects/p1/api/rename-path',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      kind: 'asset',
      fromPath: 'a.png',
      toPath: 'img/b.png',
    });
  });

  test.each([
    [
      '404',
      'a.png',
      'b.png',
      () => problem(404, 'urn:openknowledge:error:doc-not-found'),
      { kind: 'source-gone' },
    ],
    [
      '409',
      'a.png',
      'b.png',
      () => problem(409, 'urn:openknowledge:error:doc-already-exists'),
      { kind: 'name-taken' },
    ],
    [
      '409 on a case clash with another record',
      'img/a.png',
      'img/logo.png',
      () =>
        problemWith(409, 'urn:openknowledge:error:name-collision', {
          reason: 'case-clash',
          clashesWith: 'img/Logo.png',
        }),
      { kind: 'name-clash', clashesWith: 'img/Logo.png' },
    ],
    [
      '400 invalid path',
      'a.png',
      'b .png',
      () => problem(400, 'urn:openknowledge:error:invalid-request'),
      { kind: 'refused', reason: 'invalid-path' },
    ],
    [
      '400 reserved path',
      'a.png',
      '.openknowledge/a.png',
      () => problem(400, 'urn:openknowledge:error:reserved-doc-name'),
      { kind: 'refused', reason: 'reserved-path' },
    ],
    [
      '422',
      'a.png',
      'b.png',
      () => problem(422, 'urn:openknowledge:error:rename-too-many-documents'),
      { kind: 'refused', reason: 'too-many-references' },
    ],
    [
      '500',
      'a.png',
      'b.png',
      () => problem(500, 'urn:openknowledge:error:storage-error'),
      { kind: 'transient' },
    ],
  ])('maps %s', async (_label, from, to, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.renamePath(from as RelPath, to as RelPath)).toEqual(expected);
  });
});

describe('rewriteAssetLinks', () => {
  test('POSTs the paths and the named pages, and answers the rewritten and skipped pages', async () => {
    const { http, sent } = cloud(() =>
      json(200, {
        rewrittenDocs: [{ docName: 'notes', rewrites: 2 }],
        skippedDocs: [
          { docName: 'gone', reason: 'not_found' },
          { docName: 'fixed', reason: 'already_linked' },
        ],
      }),
    );

    expect(
      await http.rewriteAssetLinks('image.png' as RelPath, 'pasted-1.png' as RelPath, [
        'notes',
        'gone',
        'fixed',
      ]),
    ).toEqual({
      kind: 'answered',
      rewritten: ['notes'],
      skipped: [
        { docName: 'gone', reason: 'not_found' },
        { docName: 'fixed', reason: 'already_linked' },
      ],
    });
    const [request] = sent;
    expect(`${request?.method} ${request?.url}`).toBe(
      'POST http://cloud.test/projects/p1/v1/brains/local/asset-links/rewrite',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      fromPath: 'image.png',
      toPath: 'pasted-1.png',
      docNames: ['notes', 'gone', 'fixed'],
    });
  });

  test('names the cloud brain by its ID on the public API, under its /brains/ address', async () => {
    const brainId = '0d1e6a2c-6f5b-4c1f-9d7e-2a3b4c5d6e7f';
    const sent: string[] = [];
    const http = createAssetHttp(
      `https://cloud.test/projects/${brainId}`,
      async (url) => {
        sent.push(url);
        return json(200, { rewrittenDocs: [], skippedDocs: [] });
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );

    await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes']);
    expect(sent).toEqual([
      `https://cloud.test/brains/${brainId}/v1/brains/${brainId}/asset-links/rewrite`,
    ]);
  });

  test.each([
    ['a refused path', () => apiError(400, 'BAD_REQUEST'), { kind: 'refused' }],
    [
      'a permanent document refusal before any rewrite',
      () => apiError(413, 'PAYLOAD_TOO_LARGE', { rewrittenDocs: [], failedDoc: 'notes' }),
      { kind: 'interrupted', rewritten: [], refusedDocs: ['notes'] },
    ],
    [
      'a failure after some pages were rewritten',
      () => apiError(409, 'STORE_REFUSED', { rewrittenDocs: [{ docName: 'notes', rewrites: 1 }] }),
      { kind: 'interrupted', rewritten: ['notes'] },
    ],
    [
      'a page with malformed frontmatter after some pages were rewritten',
      () =>
        apiError(400, 'FRONTMATTER_MALFORMED', {
          rewrittenDocs: [{ docName: 'notes', rewrites: 1 }],
          failedDoc: 'later',
        }),
      { kind: 'interrupted', rewritten: ['notes'], refusedDocs: ['later'] },
    ],
    [
      'a page another writer was changing, with a retry time',
      () =>
        json(
          409,
          {
            defined: true,
            code: 'CONCURRENT_OVERWRITE_REFUSED',
            message: 'The document changed during the edit.',
            data: { rewrittenDocs: [{ docName: 'notes', rewrites: 1 }], failedDoc: 'later' },
          },
          { 'retry-after': '3' },
        ),
      { kind: 'interrupted', rewritten: ['notes'], retryAfterMs: 3_000 },
    ],
    [
      'a full session table before any page was rewritten, with its retry time',
      () =>
        json(
          503,
          {
            defined: true,
            code: 'TOO_MANY_AGENT_SESSIONS',
            message: 'Too many agent sessions.',
            data: { rewrittenDocs: [] },
          },
          { 'retry-after': '10' },
        ),
      { kind: 'transient', retryAfterMs: 10_000 },
    ],
    [
      'a failure the cloud may clear, stopped at a page after some pages were rewritten',
      () =>
        apiError(503, 'SERVICE_UNAVAILABLE', {
          rewrittenDocs: [{ docName: 'notes', rewrites: 1 }],
          failedDoc: 'later',
        }),
      { kind: 'interrupted', rewritten: ['notes'] },
    ],
    [
      'a failure before any page was rewritten',
      () => apiError(503, 'SERVICE_UNAVAILABLE', { rewrittenDocs: [] }),
      { kind: 'transient' },
    ],
    ['an undefined 500', () => apiError(500, 'INTERNAL_SERVER_ERROR'), { kind: 'transient' }],
    ['503', () => bare(503), { kind: 'transient' }],
    ['a 401', () => apiError(401, 'UNAUTHORIZED'), { kind: 'transient' }],
    [
      'a 200 with a skip reason outside the closed set',
      () => json(200, { rewrittenDocs: [], skippedDocs: [{ docName: 'x', reason: 'busy' }] }),
      { kind: 'answered', rewritten: [], skipped: [{ docName: 'x', reason: 'busy' }] },
    ],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes'])).toEqual(
      expected,
    );
  });

  test('a request that never reaches the cloud is an unreachable transient', async () => {
    const { http } = cloud(() => {
      throw new TypeError('fetch failed');
    });

    expect(await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes'])).toEqual(
      { kind: 'transient', unreachable: true },
    );
  });

  test('sends each link edit with its own request ID and refuses to follow a redirect', async () => {
    const { http, sent } = cloud(() =>
      json(200, { rewrittenDocs: [], removedDocs: [], skippedDocs: [] }),
    );

    await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes']);
    await http.removeAssetLinks(['a.png' as RelPath], ['notes']);
    const requestIds = sent.map(({ headers }) => headers.get('x-request-id'));
    expect(requestIds).toEqual([
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      expect.stringMatching(/^[0-9a-f-]{36}$/),
    ]);
    expect(new Set(requestIds).size).toBe(2);
    expect(sent.map(({ redirect }) => redirect)).toEqual(['error', 'error']);
  });

  test('logs a failure the cloud did not classify with its own classification and the request ID', async () => {
    const { http, sent, logged } = cloud(
      () => new Response('{', { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    expect(await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes'])).toEqual(
      { kind: 'transient' },
    );
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: {
          event: 'asset.http.link-edit-failed',
          op: 'rewrite',
          source: 'response',
          kind: 'malformed-response',
          code: null,
          status: null,
          requestId: sent[0]?.headers.get('x-request-id'),
        },
      },
    ]);
  });

  test('a gateway 400 keeps a link repair retryable and logs its request ID', async () => {
    const { http, sent, logged } = cloud(
      () => new Response('Request Header Or Cookie Too Large', { status: 400 }),
    );

    expect(await http.rewriteAssetLinks('a.png' as RelPath, 'b.png' as RelPath, ['notes'])).toEqual(
      {
        kind: 'transient',
      },
    );
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: expect.objectContaining({
          event: 'asset.http.link-edit-failed',
          source: 'gateway',
          status: 400,
          requestId: sent[0]?.headers.get('x-request-id'),
        }),
      },
    ]);
  });
});

describe('removeAssetLinks', () => {
  test('POSTs the paths and the named pages, and answers the pages changed and skipped', async () => {
    const { http, sent } = cloud(() =>
      json(200, {
        removedDocs: [{ docName: 'notes', rewrites: 2 }],
        skippedDocs: [
          { docName: 'gone', reason: 'not_found' },
          { docName: 'plain', reason: 'not_linked' },
        ],
      }),
    );

    expect(
      await http.removeAssetLinks(
        ['image.png' as RelPath, 'pasted-1.png' as RelPath],
        ['notes', 'gone', 'plain'],
      ),
    ).toEqual({
      kind: 'answered',
      removed: ['notes'],
      skipped: [
        { docName: 'gone', reason: 'not_found' },
        { docName: 'plain', reason: 'not_linked' },
      ],
    });
    const [request] = sent;
    expect(`${request?.method} ${request?.url}`).toBe(
      'POST http://cloud.test/projects/p1/v1/brains/local/asset-links/remove',
    );
    expect(JSON.parse(String(request?.body))).toEqual({
      paths: ['image.png', 'pasted-1.png'],
      docNames: ['notes', 'gone', 'plain'],
    });
  });

  test.each([
    ['a refused path', () => apiError(400, 'BAD_REQUEST'), { kind: 'refused' }],
    [
      'a failure after some pages were changed',
      () => apiError(409, 'STORE_REFUSED', { removedDocs: [{ docName: 'notes', rewrites: 1 }] }),
      { kind: 'interrupted', removed: ['notes'] },
    ],
    [
      'a failure that names only rewritten pages',
      () => apiError(409, 'STORE_REFUSED', { rewrittenDocs: [{ docName: 'notes', rewrites: 1 }] }),
      { kind: 'transient' },
    ],
    ['503', () => bare(503), { kind: 'transient' }],
    [
      'a 200 without the removed pages',
      () => json(200, { rewrittenDocs: [], skippedDocs: [] }),
      { kind: 'transient' },
    ],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.removeAssetLinks(['a.png' as RelPath], ['notes'])).toEqual(expected);
  });

  test('a request that never reaches the cloud is an unreachable transient', async () => {
    const { http } = cloud(() => {
      throw new TypeError('fetch failed');
    });

    expect(await http.removeAssetLinks(['a.png' as RelPath], ['notes'])).toEqual({
      kind: 'transient',
      unreachable: true,
    });
  });
});

describe('pageNames', () => {
  const at = '2026-10-09T00:00:00.000Z';
  const doc = (id: string, path: string, documentType = 'markdown') => ({
    kind: 'document',
    id,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    title: path,
    documentType,
    size: 1,
    version: '1.1',
    executable: false,
    createdAt: at,
    updatedAt: at,
  });
  const asset = (id: string, path: string) => ({
    kind: 'asset',
    id,
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: at,
    updatedAt: at,
    size: 1,
    contentType: 'image/png',
    assetClass: 'png',
    mediaKind: 'image',
    sha256: null,
    etag: null,
    executable: false,
    status: 'complete',
    assetReason: null,
  });

  function files(pages: readonly (readonly unknown[] | Response)[]) {
    const asked: URLSearchParams[] = [];
    const http = createAssetHttp(
      BRAIN,
      async (url) => {
        const query = new URL(url).searchParams;
        asked.push(query);
        const index = Number(query.get('cursor') ?? '0');
        const page = pages[index];
        if (page === undefined) throw new Error(`no page ${index}`);
        if (page instanceof Response) return page;
        return json(200, {
          items: page,
          nextCursor: index + 1 < pages.length ? String(index + 1) : null,
          folderRevision: null,
        });
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );
    return { http, asked };
  }

  test('names each wanted page by its path across pages of one recursive document listing, and never an asset', async () => {
    const { http, asked } = files([
      [doc('p-readme', 'README.md'), asset('p-shot', 'shot.png')],
      [doc('p-guide', 'docs/guide.mdx'), doc('p-config', 'docs/config.yaml', 'text')],
      [doc('p-notes', 'docs/deep/notes.md')],
    ]);

    expect(
      await http.pageNames(new Set(['p-guide', 'p-notes', 'p-config', 'p-shot', 'p-missing'])),
    ).toEqual({
      kind: 'listed',
      names: new Map([
        ['p-guide', 'docs/guide'],
        ['p-config', 'docs/config.yaml'],
        ['p-notes', 'docs/deep/notes'],
      ]),
      complete: true,
    });
    expect(asked.map((query) => query.get('cursor'))).toEqual([null, '1', '2']);
    expect(asked.map((query) => query.get('recursive'))).toEqual(['true', 'true', 'true']);
    expect(asked.map((query) => query.get('kind[0]'))).toEqual([
      'document',
      'document',
      'document',
    ]);
  });

  test('stops listing once every wanted page is named', async () => {
    const { http, asked } = files([[doc('p-readme', 'README.md')], [doc('p-guide', 'guide.md')]]);

    expect(await http.pageNames(new Set(['p-readme']))).toEqual({
      kind: 'listed',
      names: new Map([['p-readme', 'README']]),
      complete: true,
    });
    expect(asked).toHaveLength(1);
  });

  test('a listing that changes between its pages answers transient instead of a partial listing', async () => {
    const { http } = files([
      [doc('p-readme', 'README.md')],
      apiError(412, 'PRECONDITION_FAILED', {
        reason: 'listing_changed',
        type: 'urn:openknowledge:error:listing-changed',
      }),
    ]);

    expect(await http.pageNames(new Set(['p-missing']))).toEqual({ kind: 'transient' });
  });

  test('a wanted page listed with a name it cannot read answers transient', async () => {
    const { http } = files([[doc('p-odd', 'odd', 'markdown')]]);

    expect(await http.pageNames(new Set(['p-odd']))).toEqual({ kind: 'transient' });
  });

  test.each([
    ['a refused listing', () => apiError(503, 'SERVICE_UNAVAILABLE'), { kind: 'transient' }],
    ['an unreadable page', () => json(200, { entries: [] }), { kind: 'transient' }],
  ])('%s answers transient', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.pageNames(new Set(['p-readme']))).toEqual(expected);
  });

  test('a listing the network cannot reach answers transient and unreachable', async () => {
    const http = createAssetHttp(
      BRAIN,
      async () => {
        throw Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );

    expect(await http.pageNames(new Set(['p-readme']))).toEqual({
      kind: 'transient',
      unreachable: true,
    });
  });
});

describe('deletePath', () => {
  test('POSTs an asset-kind delete body', async () => {
    const { http, sent } = cloud(() => json(200, { deletedDocNames: [] }));

    expect(await http.deletePath('img/logo.png' as RelPath)).toEqual({ kind: 'deleted' });
    expect(JSON.parse(String(sent[0]?.body))).toEqual({ kind: 'asset', path: 'img/logo.png' });
    expect(sent[0]?.url).toBe('http://cloud.test/projects/p1/api/delete-path');
  });

  test.each([
    ['404', () => problem(404, 'urn:openknowledge:error:doc-not-found'), { kind: 'already-gone' }],
    [
      '400 invalid path',
      () => problem(400, 'urn:openknowledge:error:invalid-request'),
      { kind: 'refused', reason: 'invalid-path' },
    ],
    [
      '400 reserved path',
      () => problem(400, 'urn:openknowledge:error:reserved-doc-name'),
      { kind: 'refused', reason: 'reserved-path' },
    ],
    ['503', () => bare(503), { kind: 'transient' }],
  ])('maps %s', async (_label, respond, expected) => {
    const { http } = cloud(respond);

    expect(await http.deletePath('img/logo.png' as RelPath)).toEqual(expected);
  });
});

describe('uploadLimits', () => {
  const MIB = 1024 * 1024;
  const ADVERTISED = {
    maxSize: 64 * MIB,
    singlePartMaxSize: 6 * MIB,
    partSize: 5 * MIB,
    maxConcurrentParts: 2,
  };
  const serverInfo = (extra: Record<string, unknown>) =>
    json(200, { serverInstanceId: 'srv-1', ...extra });

  test('GETs server-info under the brain and answers the advertised limits without unknown keys', async () => {
    const { http, sent, logged } = cloud(() =>
      serverInfo({ uploadLimits: { ...ADVERTISED, resumable: true } }),
    );

    expect(await http.uploadLimits()).toStrictEqual({ kind: 'advertised', limits: ADVERTISED });
    expect(sent.map(({ url, method }) => [method, url])).toEqual([
      ['GET', 'http://cloud.test/projects/p1/api/server-info'],
    ]);
    expect(logged).toEqual([]);
  });

  test('clamps advertised values the multipart protocol cannot use', async () => {
    const { http } = cloud(() =>
      serverInfo({
        uploadLimits: {
          maxSize: 30 * MIB,
          singlePartMaxSize: 40 * MIB,
          partSize: 1,
          maxConcurrentParts: 1000,
        },
      }),
    );

    expect(await http.uploadLimits()).toEqual({
      kind: 'advertised',
      limits: {
        maxSize: 30 * MIB,
        singlePartMaxSize: 30 * MIB,
        partSize: 5 * MIB,
        maxConcurrentParts: 8,
      },
    });
  });

  test('a server that advertises no limits answers none without a warning', async () => {
    const { http, logged } = cloud(() => serverInfo({}));

    expect(await http.uploadLimits()).toEqual({ kind: 'none' });
    expect(logged).toEqual([]);
  });

  test('a non-2xx server-info answers unavailable and logs one bounded warning', async () => {
    const { http, logged } = cloud(() => bare(503));

    expect(await http.uploadLimits()).toEqual({ kind: 'unavailable' });
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: { event: 'asset.http.unexpected-status', op: 'server-info', status: 503 },
      },
    ]);
  });

  test.each([
    ['a network failure', new TypeError('fetch failed'), 'TypeError'],
    ['a timeout', new DOMException('signal timed out', 'TimeoutError'), 'TimeoutError'],
  ])('%s answers unavailable and logs one bounded warning', async (_label, failure, error) => {
    const { http, logged } = cloud(() => {
      throw failure;
    });

    expect(await http.uploadLimits()).toEqual({ kind: 'unavailable' });
    expect(logged).toEqual([
      {
        level: 'warn',
        entry: { event: 'asset.http.transient', op: 'server-info', error, code: null },
      },
    ]);
  });

  test.each([
    ['a body without a server instance', () => json(200, { uploadLimits: ADVERTISED })],
    [
      'a newer runtime profile and history capability',
      () =>
        serverInfo({
          runtimeProfile: 'a-profile-this-daemon-predates',
          historyCapability: 'a-capability-this-daemon-predates',
          fileOps: { upload: 'yes', somethingNew: true },
          uploadLimits: ADVERTISED,
        }),
    ],
  ])('%s still answers the advertised limits without a log', async (_label, respond) => {
    const { http, logged } = cloud(respond);

    expect(await http.uploadLimits()).toStrictEqual({ kind: 'advertised', limits: ADVERTISED });
    expect(logged).toEqual([]);
  });

  test('a zero single-part size is clamped rather than rejecting the advertisement', async () => {
    const { http } = cloud(() =>
      serverInfo({ uploadLimits: { ...ADVERTISED, singlePartMaxSize: 0 } }),
    );

    expect(await http.uploadLimits()).toStrictEqual({
      kind: 'advertised',
      limits: { ...ADVERTISED, singlePartMaxSize: 1 },
    });
  });

  test.each([
    [
      'limits that are not numbers',
      () => serverInfo({ uploadLimits: { ...ADVERTISED, maxSize: '64 MiB' } }),
    ],
    ['a zero cap', () => serverInfo({ uploadLimits: { ...ADVERTISED, maxSize: 0 } })],
    ['limits that are not an object', () => serverInfo({ uploadLimits: [64 * MIB] })],
    ['a body that is not an object', () => json(200, ['srv-1'])],
    ['a body that is not JSON', () => new Response('<html>gateway</html>', { status: 200 })],
  ])(
    '%s answers unavailable and logs one bounded malformed-success error',
    async (_label, respond) => {
      const { http, logged } = cloud(respond);

      expect(await http.uploadLimits()).toEqual({ kind: 'unavailable' });
      expect(logged).toEqual([
        { level: 'error', entry: { event: 'asset.http.malformed-success', op: 'server-info' } },
      ]);
    },
  );

  test('a caller abort rejects with the abort reason instead of answering', async () => {
    const stop = new AbortController();
    const reason = new Error('daemon stopping');
    const { http } = cloud(() => {
      stop.abort(reason);
      throw new DOMException('aborted', 'AbortError');
    });

    await expect(http.uploadLimits(stop.signal)).rejects.toBe(reason);
  });
});
