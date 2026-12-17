import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ASSET_DELIVERY_HEADER } from '@inkeep/openknowledge-core';
import { assetDownloadPath } from '@inkeep/openknowledge-core/public-api/brain-routes';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import {
  assetHref,
  attachmentAssetHref,
  installBrainOriginSource,
  namedAttachmentAssetHref,
  versionedAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/runtime-logger';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { expectDeclaredAnswer } from '../../server/src/http/api-openapi.test-helper.ts';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import {
  type FolderHostRig,
  type FolderHostSandbox,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

const APP_ORIGIN = 'ok-app://localhost';
const OTHER_BRAIN = '550e8400-e29b-41d4-a716-446655440000';
const UNCOMPARED_HEADERS = new Set(['date', 'connection', 'keep-alive', 'transfer-encoding']);
const PUBLIC_API: Parameters<typeof expectDeclaredAnswer>[0] = JSON.parse(
  readFileSync(new URL('../../core/openapi/public-api.v1.json', import.meta.url), 'utf8'),
);

let sandbox: FolderHostSandbox | undefined;
let rig: FolderHostRig;
let logoId: string;

let setup: Promise<void> | undefined;

beforeAll(async () => {
  setup = (async () => {
    sandbox = await makeFolderHostSandbox({ 'welcome.md': '# Welcome\n' });
    await mkdir(join(sandbox.folder, 'images'), { recursive: true });
    await writeFile(join(sandbox.folder, 'images', 'logo.png'), PNG);
    await writeFile(join(sandbox.root, 'outside.png'), PNG);
    const host = await sandbox.start();
    rig = { ...sandbox, host, url: host.url, port: host.port };
    expect(await rig.host.settleProjection(10_000)).toBe(true);
    const assetId =
      rig.host.localBrain.storage.docRegistry.resolveAssetPath('images/logo.png')?.assetId;
    expect(assetId).toMatch(/^ast_/);
    logoId = assetId ?? '';
  })();
  await setup;
}, 60_000);

afterAll(async () => {
  await setup?.catch(() => undefined);
  await sandbox?.close();
});

function servedHeaders(response: Response): Record<string, string> {
  return Object.fromEntries(
    [...response.headers].filter(([name]) => !UNCOMPARED_HEADERS.has(name)),
  );
}

async function served(target: string, init?: RequestInit) {
  const response = await fetch(`${rig.url}${target}`, asCli(init));
  return {
    status: response.status,
    headers: servedHeaders(response),
    body: Buffer.from(await response.arrayBuffer()),
  };
}

function withoutRequestId(answer: Awaited<ReturnType<typeof served>>) {
  const { 'x-request-id': _requestId, ...headers } = answer.headers;
  return { ...answer, headers };
}

const byPath = (brain = 'local', query = '') =>
  `/v1/brains/${brain}/assets/download?path=images%2Flogo.png${query}`;
const byId = (query = '', brain = 'local') =>
  `/v1/brains/${brain}/assets/${logoId}/download${query === '' ? '' : `?${query}`}`;
const byVersion = (version: string, query = '') =>
  `/v1/brains/local/assets/${logoId}/versions/${version}/download${query === '' ? '' : `?${query}`}`;

test('the path form answers the whole file with its type, nosniff, its disposition and no-store', async () => {
  const download = await served(byPath());
  expect(download.status).toBe(200);
  expect(download.body).toEqual(PNG);
  expect(download.headers).toMatchObject({
    'content-type': 'image/png',
    'content-length': String(PNG.byteLength),
    'x-content-type-options': 'nosniff',
    'content-disposition': 'inline',
    'cache-control': 'no-store',
  });
  expect(download.headers['content-range']).toBeUndefined();
});

test('the ID form answers the same bytes and headers as the path form for that file', async () => {
  expect(withoutRequestId(await served(byId()))).toEqual(withoutRequestId(await served(byPath())));
});

test("the server's own brain ID answers as local does, and another brain is refused as other /v1 routes refuse it", async () => {
  const own = rig.host.localBrain.project.projectId;
  expect(withoutRequestId(await served(byPath(own)))).toEqual(
    withoutRequestId(await served(byPath())),
  );
  expect(withoutRequestId(await served(byId('', own)))).toEqual(
    withoutRequestId(await served(byId())),
  );

  const settings = withoutRequestId(await served(`/v1/brains/${OTHER_BRAIN}/settings`));
  expect(settings.status).toBe(404);
  for (const target of [byPath(OTHER_BRAIN), byId('', OTHER_BRAIN)]) {
    const refused = withoutRequestId(await served(target));
    expect(refused, target).toEqual(settings);
    expect(refused.body.includes(PNG), target).toBe(false);
  }
});

test('HEAD answers the status and headers GET gives, with no body', async () => {
  for (const target of [byPath(), byId()]) {
    const get = withoutRequestId(await served(target));
    const head = withoutRequestId(await served(target, { method: 'HEAD' }));
    expect(head, target).toEqual({ ...get, body: Buffer.alloc(0) });
  }
  const missing = byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd');
  expect((await served(missing, { method: 'HEAD' })).status).toBe((await served(missing)).status);
});

test('only If-Match * matches an existing local file without an ETag', async () => {
  const headers = { 'if-match': '"revision-7"', range: 'bytes=0-3' };
  const refused = await served(byPath(), { headers });
  expect(refused.status).toBe(412);
  expect(JSON.parse(refused.body.toString())).toMatchObject({
    code: 'PRECONDITION_FAILED',
    message: 'The target does not satisfy the request precondition.',
    data: { type: 'urn:openknowledge:error:precondition-failed' },
  });
  const head = await served(byId(), { method: 'HEAD', headers });
  expect(head.status).toBe(412);
  expect(head.body).toHaveLength(0);
  const existing = await served(byPath(), { headers: { 'if-match': '*' } });
  expect(existing.body).toEqual(PNG);
  expect(existing.headers.etag).toBeUndefined();
  const missing = await served('/v1/brains/local/assets/download?path=absent.png', { headers });
  expect(missing.status).toBe(404);
});

test('a satisfiable single byte range answers 206 with Content-Range and only those bytes', async () => {
  const range = { headers: { range: 'bytes=0-3' } };
  for (const target of [byPath(), byId()]) {
    const answer = await served(target, range);
    expect(answer.status, target).toBe(206);
    expect(answer.headers['content-range'], target).toBe(`bytes 0-3/${PNG.byteLength}`);
    expect(answer.headers['content-type'], target).toBe('image/png');
    expect(answer.headers['cache-control'], target).toBe('no-store');
    expect(answer.body, target).toEqual(PNG.subarray(0, 4));
  }
});

test('an unknown asset ID, and any version of a file, answer 404 NOT_FOUND for the asset', async () => {
  const unknown = await fetch(
    `${rig.url}/v1/brains/local/assets/${resourceIdFromUuid('asset', randomUUID())}/download`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({
    code: 'NOT_FOUND',
    data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
  });

  for (const query of ['', 'disposition=inline', 'disposition=attachment']) {
    const version = await served(byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd', query));
    expect(version.status, query).toBe(404);
    expect(JSON.parse(version.body.toString())).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
    });
  }
});

test('download routes reject unknown dispositions before looking up the file or version', async () => {
  for (const value of ['bogus', 'INLINE', '']) {
    const query = `disposition=${value}`;
    for (const target of [
      byPath('local', `&${query}`),
      byId(query),
      byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd', query),
    ]) {
      const get = await served(target);
      expect(get.status, target).toBe(400);
      expect(get.headers['content-type']).toBe('application/json');
      expect(JSON.parse(get.body.toString())).toMatchObject({
        code: 'BAD_REQUEST',
        data: {
          type: 'urn:openknowledge:error:invalid-request',
          issues: [{ path: ['disposition'], message: expect.any(String) }],
        },
      });
      const head = await served(target, { method: 'HEAD' });
      expect(head.status, target).toBe(400);
      expect(head.headers['content-type']).toBe(get.headers['content-type']);
      expect(head.body).toHaveLength(0);
    }
  }
});

test('disposition=attachment serves an attachment under the requested name with the file extension, on the path and ID forms', async () => {
  const named = `attachment; filename="Q3 report.png"; filename*=UTF-8''Q3%20report.png`;
  for (const [target, expected] of [
    [byPath('local', '&disposition=attachment&filename=Q3%20report'), named],
    [byId('disposition=attachment&filename=Q3%20report'), named],
    [byPath('local', '&disposition=attachment'), 'attachment'],
    [byId('disposition=attachment'), 'attachment'],
    [byPath('local', '&disposition=inline&filename=Q3%20report'), 'inline'],
    [byId('disposition=inline'), 'inline'],
    [byId('disposition=inline&disposition=attachment'), 'inline'],
    [byId('disposition=attachment&disposition=inline'), 'attachment'],
    [byId('filename=Q3%20report'), 'inline'],
    [byPath('local', '&download=1&filename=Q3%20report'), 'inline'],
  ] as const) {
    const answer = await served(target);
    expect(answer.status, target).toBe(200);
    expect(answer.headers['content-disposition'], target).toBe(expected);
    expect(answer.body, target).toEqual(PNG);
  }
});

test('etag on the path form selects no earlier version, as v did on the folder server: any tag serves the current file', async () => {
  const current = withoutRequestId(await served(byPath()));
  expect(current.status).toBe(200);
  expect(current.body).toEqual(PNG);
  for (const tag of ['sha256:"0000"', 'not-a-tag', '']) {
    const query = `&etag=${encodeURIComponent(tag)}`;
    expect(withoutRequestId(await served(byPath('local', query))), tag).toEqual(current);
  }
});

test('openknowledge-asset-delivery: bytes is accepted on every form and answers the bytes', async () => {
  const init = { headers: { [ASSET_DELIVERY_HEADER]: 'bytes' } };
  for (const target of [byPath(), byId()]) {
    const answer = await served(target, init);
    expect(answer.status, target).toBe(200);
    expect(answer.body, target).toEqual(PNG);
  }
  expect((await served(byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd'), init)).status).toBe(404);
});

test('an openknowledge-connection-type outside the accepted list is refused on every form with a 400 that names the header and no file bytes', async () => {
  const init = { headers: { 'openknowledge-connection-type': 'carrier_pigeon' } };
  for (const target of [byPath(), byId(), byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd')]) {
    const refused = await served(target, init);
    expect({ target, status: refused.status }).toEqual({ target, status: 400 });
    expect(refused.headers['content-type'], target).toBe('application/json');
    expect(refused.body.includes(PNG), target).toBe(false);
    const body = JSON.parse(refused.body.toString());
    expect(body, target).toEqual({
      code: 'AGENT_HEADER_INVALID',
      message: expect.stringContaining('openknowledge-connection-type'),
      data: {
        field: 'openknowledge-connection-type',
      },
    });
    expectDeclaredAnswer(
      PUBLIC_API,
      { path: assetDownloadPath('path'), method: 'get' },
      { status: refused.status, contentType: refused.headers['content-type'] ?? null, body },
      target,
    );
    const head = await served(target, { ...init, method: 'HEAD' });
    expect({ target, status: head.status, bytes: head.body.byteLength }).toEqual({
      target,
      status: 400,
      bytes: 0,
    });
  }
});

test('a download with no openknowledge-connection-type, as an image tag sends it, or with a listed one answers the file', async () => {
  const missingAndListed: Record<string, string>[] = [
    {},
    { 'openknowledge-connection-type': 'browser' },
  ];
  for (const target of [byPath(), byId()]) {
    for (const headers of missingAndListed) {
      const label = `${target} ${JSON.stringify(headers)}`;
      const download = await fetch(`${rig.url}${target}`, { headers });
      expect(download.status, label).toBe(200);
      expect(Buffer.from(await download.arrayBuffer()), label).toEqual(PNG);
      const head = await fetch(`${rig.url}${target}`, { headers, method: 'HEAD' });
      expect(head.status, label).toBe(200);
    }
  }
});

test('a path that leaves the brain answers the declared 403 OUTSIDE_BRAIN with no file bytes and no retry', async () => {
  const refused = await served('/v1/brains/local/assets/download?path=..%2Foutside.png');
  expect(refused.status).toBe(403);
  expect(refused.headers['content-type']).toBe('application/json');
  expect(refused.headers['retry-after']).toBeUndefined();
  expect(refused.body.includes(PNG)).toBe(false);
  const body = JSON.parse(refused.body.toString());
  expect(body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
  expect(body).not.toHaveProperty('data');
  expectDeclaredAnswer(
    PUBLIC_API,
    { path: assetDownloadPath('path'), method: 'get' },
    { status: refused.status, contentType: refused.headers['content-type'] ?? null, body },
    'path-escape',
  );
});

test('a path the brain cannot serve answers 404 NOT_FOUND for the asset with no file bytes, whether it names no file, is missing, empty, malformed or non-canonical', async () => {
  for (const query of [
    '?path=images%2Fnone.png',
    '',
    '?path=',
    '?path=images%2F%00.png',
    '?path=images',
    '?path=images%2F.%2Flogo.png',
    '?path=images%2Flogo.png%2Finner.png',
    `?path=images%2F${'n'.repeat(300)}.png`,
  ]) {
    const refused = await served(`/v1/brains/local/assets/download${query}`);
    expect({ query, status: refused.status }).toEqual({ query, status: 404 });
    expect(refused.headers['content-type'], query).toBe('application/json');
    expect(refused.body.includes(PNG), query).toBe(false);
    expect(JSON.parse(refused.body.toString()), query).toMatchObject({
      code: 'NOT_FOUND',
      data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
    });
  }
});

test.skipIf(process.platform === 'win32')(
  'a path through a symlink loop answers 404 NOT_FOUND for the asset with no file bytes',
  async () => {
    const name = `loop-${randomUUID()}.png`;
    const loop = join(rig.folder, 'images', name);
    await symlink(name, loop);
    try {
      const refused = await served(`/v1/brains/local/assets/download?path=images%2F${name}`);
      expect(refused.status).toBe(404);
      expect(refused.headers['content-type']).toBe('application/json');
      expect(refused.body.includes(PNG)).toBe(false);
      expect(JSON.parse(refused.body.toString())).toMatchObject({
        code: 'NOT_FOUND',
        data: { resource: 'asset', type: 'urn:openknowledge:error:asset-not-found' },
      });
    } finally {
      await rm(loop, { force: true });
    }
  },
);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'a file the server cannot reach for a reason other than its absence answers 500, not 404',
  async () => {
    const locked = join(rig.folder, 'images', `locked-${randomUUID()}`);
    await mkdir(locked);
    await writeFile(join(locked, 'kept.png'), PNG);
    await chmod(locked, 0o000);
    try {
      const path = encodeURIComponent(`images/${locked.split('/').at(-1)}/kept.png`);
      const refused = await served(`/v1/brains/local/assets/download?path=${path}`);
      expect(refused.status).toBe(500);
      expect(refused.headers['retry-after']).toBeUndefined();
      expect(refused.body.includes(PNG)).toBe(false);
      expect(JSON.parse(refused.body.toString())).toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        data: { type: 'urn:openknowledge:error:internal' },
      });
    } finally {
      await chmod(locked, 0o755);
    }
  },
);

test('each download answer and refusal echoes the request ID and writes one access line under its route template, without the file path', async () => {
  const accessLines: Record<string, unknown>[] = [];
  const previous = setRuntimeLoggerFactory(() => ({
    error: () => undefined,
    warn: () => undefined,
    debug: () => undefined,
    info: (data, message) => {
      if ((data as { event?: unknown }).event === 'api.access')
        accessLines.push({ ...(data as Record<string, unknown>), message });
    },
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const missingPath = '/v1/brains/local/assets/download?path=images%2Fnone.png';
  const foreignOrigin = { origin: 'http://evil.example' };
  const proxied = { 'x-forwarded-for': '203.0.113.7' };
  for (const [index, [target, method, status, route, headers]] of (
    [
      [byPath(), 'GET', 200, assetDownloadPath('path'), {}],
      [byPath(), 'HEAD', 200, assetDownloadPath('path'), {}],
      [byId(), 'GET', 200, assetDownloadPath('id'), {}],
      [byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd'), 'GET', 404, assetDownloadPath('version'), {}],
      [missingPath, 'GET', 404, assetDownloadPath('path'), {}],
      [byPath(), 'GET', 403, assetDownloadPath('path'), foreignOrigin],
      [
        byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd'),
        'GET',
        403,
        assetDownloadPath('version'),
        foreignOrigin,
      ],
      [byId(), 'GET', 403, assetDownloadPath('id'), proxied],
      [byPath(), 'POST', 405, assetDownloadPath('path'), {}],
      [byPath(), 'POST', 403, assetDownloadPath('path'), foreignOrigin],
    ] as const
  ).entries()) {
    const requestId = `download-${index}`;
    const response = await fetch(`${rig.url}${target}`, {
      method,
      headers: { 'openknowledge-connection-type': 'cli', ...headers, 'x-request-id': requestId },
    });
    await response.arrayBuffer();
    expect({ target, method, status: response.status }).toEqual({ target, method, status });
    expect(response.headers.get('x-request-id'), target).toBe(requestId);
    await vi.waitFor(() =>
      expect(accessLines.filter((line) => line.requestId === requestId)).toHaveLength(1),
    );
    const line = accessLines.find((entry) => entry.requestId === requestId);
    expect(line, target).toMatchObject({
      event: 'api.access',
      method,
      route,
      status,
      message: expect.any(String),
    });
    expect(JSON.stringify(line), target).not.toMatch(/logo\.png|none\.png|images/);
  }

  const minted = await fetch(`${rig.url}${byPath()}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  await minted.arrayBuffer();
  const mintedId = minted.headers.get('x-request-id');
  expect(mintedId).toMatch(/^[A-Za-z0-9._-]{1,128}$/);
  await vi.waitFor(() =>
    expect(accessLines.filter((line) => line.requestId === mintedId)).toHaveLength(1),
  );
  const linesPerRequest = Object.fromEntries(
    [...Map.groupBy(accessLines, (line) => String(line.requestId))].map(([id, lines]) => [
      id,
      lines.length,
    ]),
  );
  expect(linesPerRequest).toEqual(
    Object.fromEntries(Object.keys(linesPerRequest).map((id) => [id, 1])),
  );
});

test('a method other than GET and HEAD is not allowed, in plain text', async () => {
  const answer = await fetch(`${rig.url}${byPath()}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });
  expect(answer.status).toBe(405);
  expect(answer.headers.get('allow')).toBe('GET, HEAD');
  expect(answer.headers.get('content-type')).toBe('text/plain; charset=utf-8');
});

test('the ingress, origin and app-origin grant that guard the asset route guard the download routes', async () => {
  for (const [target, path] of [
    [byPath(), assetDownloadPath('path')],
    [byId(), assetDownloadPath('id')],
    [byVersion('aver_01jcx3r7m8e9fq2v5w6yz0abcd'), assetDownloadPath('version')],
  ] as const) {
    const foreignHost = await rawRequest(rig.port, target, { headers: { host: 'evil.example' } });
    const proxied = await fetch(`${rig.url}${target}`, {
      headers: { 'openknowledge-connection-type': 'cli', 'x-forwarded-for': '203.0.113.7' },
    });
    const foreignOrigin = await fetch(`${rig.url}${target}`, {
      headers: { 'openknowledge-connection-type': 'cli', origin: 'http://evil.example' },
    });
    const refusals = [
      {
        code: 'HOST_NOT_ALLOWED',
        status: foreignHost.status,
        contentType: String(foreignHost.headers['content-type']),
        body: JSON.parse(foreignHost.body),
      },
      {
        code: 'HOST_NOT_ALLOWED',
        status: proxied.status,
        contentType: proxied.headers.get('content-type'),
        body: await proxied.json(),
      },
      {
        code: 'INVALID_ORIGIN',
        status: foreignOrigin.status,
        contentType: foreignOrigin.headers.get('content-type'),
        body: await foreignOrigin.json(),
      },
    ];
    for (const { code, ...answer } of refusals) {
      const where = `${target} ${code}`;
      expect(answer.status, where).toBe(403);
      expectDeclaredAnswer(PUBLIC_API, { path, method: 'get' }, answer, where);
      expect(answer.body, where).toMatchObject({ code });
    }
  }

  for (const target of [byPath(), byId()]) {
    const fromApp = await fetch(`${rig.url}${target}`, {
      headers: { 'openknowledge-connection-type': 'cli', origin: APP_ORIGIN },
    });
    expect(fromApp.status, target).toBe(200);
    expect(fromApp.headers.get('access-control-allow-origin'), target).toBe(APP_ORIGIN);

    const preflight = await fetch(`${rig.url}${target}`, {
      method: 'OPTIONS',
      headers: {
        'openknowledge-connection-type': 'cli',
        origin: APP_ORIGIN,
        'access-control-request-method': 'GET',
        'access-control-request-headers': ASSET_DELIVERY_HEADER.toLowerCase(),
      },
    });
    expect(preflight.status, target).toBe(204);
    expect(preflight.headers.get('access-control-allow-origin'), target).toBe(APP_ORIGIN);
    expect(
      preflight.headers
        .get('access-control-allow-headers')
        ?.split(',')
        .map((name) => name.trim().toLowerCase()),
      target,
    ).toContain(ASSET_DELIVERY_HEADER.toLowerCase());
  }
});

test.each([
  { address: 'the server origin alone', origin: () => rig.url },
  {
    address: 'the server origin and its brain ID',
    origin: () => ({ origin: rig.url, brainId: rig.host.localBrain.project.projectId }),
  },
])(
  'the file links the editor builds from $address are served by this server',
  async ({ origin }) => {
    installBrainOriginSource(origin);
    try {
      const link = assetHref('images/logo.png');
      expect(link.startsWith(`${rig.url}/v1/brains/`)).toBe(true);
      for (const href of [link, versionedAssetHref(link, '"sha256-listed"')]) {
        const response = await fetch(href, { headers: { 'openknowledge-connection-type': 'cli' } });
        expect({ href, status: response.status }).toEqual({ href, status: 200 });
        expect(Buffer.from(await response.arrayBuffer())).toEqual(PNG);
      }

      const seek = await fetch(link, {
        headers: { 'openknowledge-connection-type': 'cli', range: 'bytes=0-3' },
      });
      expect({ status: seek.status, range: seek.headers.get('content-range') }).toEqual({
        status: 206,
        range: `bytes 0-3/${PNG.byteLength}`,
      });
      await seek.arrayBuffer();

      const saved = await fetch(namedAttachmentAssetHref(attachmentAssetHref(link), 'Brand mark'), {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      await saved.arrayBuffer();
      expect(saved.headers.get('content-disposition')).toMatch(/^attachment;.*Brand%20mark\.png/);
    } finally {
      installBrainOriginSource(() => null);
    }
  },
);
