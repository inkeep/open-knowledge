import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { assetHref } from '@inkeep/openknowledge-core/utils/asset-href';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { rawRequest } from '../../../server/src/synthetic-http.test-helper';
import { threadUrlFromCollabUrl } from '../../src/lib/acp/thread-client';
import { fetchApiConfig } from '../../src/lib/api-config';
import { connectBrainApi } from '../../src/lib/brain-api-support';
import { getCollaborationBrainId } from '../../src/lib/brain-capabilities';
import { installClientFetchWrapper } from '../../src/lib/client-fetch';
import { shownBrainPublicApiEndpoint } from '../../src/lib/public-api-client';
import {
  createRestartableServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type RestartableServer,
} from './test-harness';

const nativeFetch = globalThis.fetch;
let host: RestartableServer | undefined;
let root: string;
let origin: string;
let firstBrain: string;
let asset: URL;
let thread: string;
let secondFolderFiles: string[];
const wire: { path: string; name: string | null }[] = [];

async function contentFiles(folder: string): Promise<string[]> {
  return (await readdir(folder)).filter((name) => !name.startsWith('.')).sort();
}

async function start(folder: string, text: string, port?: number) {
  const contentDir = join(root, folder);
  await mkdir(contentDir);
  await writeFile(join(contentDir, 'sample.md'), text);
  await writeFile(join(contentDir, 'sample.txt'), text);
  return createRestartableServer({ contentDir, port });
}

async function upload() {
  const endpoint = shownBrainPublicApiEndpoint();
  if (endpoint === undefined) throw new Error('No brain is shown in the page');
  return v1UploadAnswer(
    await uploadOverV1(endpoint.base, new TextEncoder().encode('attachment'), {
      brainId: endpoint.brainId,
      fetch: endpoint.fetch,
      target: {
        kind: 'new',
        name: 'attachment.txt',
        placement: 'parent_dir',
        parentDocumentPath: 'sample.md',
      },
    }),
  );
}

async function readDocument() {
  const { api, brainId } = await connectBrainApi('except-outputs');
  return api.brains.documents.content.lookup({ brainId, path: 'sample.md' });
}

async function upgrade(url: string): Promise<number> {
  const socket = new WebSocket(url);
  const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  try {
    return await new Promise<number>((resolve, reject) => {
      socket.on('error', reject);
      socket.once('upgrade', (response) => {
        socket.once('open', () => resolve(response.statusCode ?? 0));
      });
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        response.once('end', () => resolve(response.statusCode ?? 0));
      });
    });
  } finally {
    socket.terminate();
    await closed;
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'page-request-identity-'));
  host = await start('first', 'First brain\n');
  origin = `http://127.0.0.1:${host.port}`;
  const windowFetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(
      input instanceof Request ? input : new URL(String(input), origin),
      init,
    );
    wire.push({
      path: new URL(request.url).pathname,
      name: request.headers.get('openknowledge-brain-id'),
    });
    if (request.body !== null) {
      const url = new URL(request.url);
      const body = Buffer.from(await request.arrayBuffer());
      const answer = await rawRequest(Number(url.port), url.pathname + url.search, {
        method: request.method,
        headers: {
          ...Object.fromEntries(request.headers),
          'content-length': String(body.byteLength),
        },
        body,
      });
      return new Response(answer.body, {
        status: answer.status,
        headers: { 'content-type': String(answer.headers['content-type']) },
      });
    }
    return nativeFetch(request);
  };
  const page = Object.assign(new EventTarget(), {
    location: new URL(origin),
    fetch: windowFetch,
    Event,
  });
  vi.stubGlobal('window', page);
  installClientFetchWrapper();
  vi.stubGlobal('fetch', page.fetch);
  const opening = await fetchApiConfig();
  expect(opening.status).toBe('ok');
  firstBrain = z.string().parse(getCollaborationBrainId(false));
  expect(wire[0]).toEqual({ path: '/v1/brains/local/bootstrap', name: null });
  const config = await fetch('/v1/brains/local/bootstrap');
  expect(config.status).toBe(200);
  expect(await config.json()).toMatchObject({ projectId: firstBrain });
  expect(wire.at(-1)).toEqual({ path: '/v1/brains/local/bootstrap', name: firstBrain });
  expect(await readDocument()).toMatchObject({ content: 'First brain\n' });
  expect(wire.at(-1)).toEqual({
    path: `/v1/brains/${firstBrain}/documents/content`,
    name: firstBrain,
  });
  expect(await upload()).toMatchObject({ status: 200, path: 'attachment.txt' });
  expect(await readFile(join(host.contentDir, 'attachment.txt'), 'utf8')).toBe('attachment');
  expect(wire.at(-1)?.name).toBe(firstBrain);
  expect(wire.at(-1)?.path).toMatch(
    new RegExp(`^/v1/brains/${firstBrain}/uploads/[^/]+/complete$`),
  );
  asset = new URL(assetHref('sample.txt'), origin);
  expect(asset.pathname).toBe(`/v1/brains/${firstBrain}/assets/download`);
  expect(asset.searchParams.get('path')).toBe('sample.txt');
  const bytes = await nativeFetch(asset);
  expect(bytes.status).toBe(200);
  expect(await bytes.text()).toBe('First brain\n');
  if (opening.status !== 'ok') throw new Error('Missing opening configuration');
  thread = z
    .string()
    .parse(threadUrlFromCollabUrl(opening.config.collabUrl, { origin, brainId: firstBrain }));
  expect(new URL(thread).searchParams.get('openknowledge-brain-id')).toBe(firstBrain);
  expect(await upgrade(thread)).toBe(101);
  const { port } = host;
  await host.shutdown();
  host = undefined;
  host = await start('second', 'Second brain\n', port);
  secondFolderFiles = await contentFiles(host.contentDir);
  const current = await nativeFetch(new URL('/v1/brains/local/bootstrap', origin));
  expect(current.status).toBe(200);
  expect(z.object({ projectId: z.string() }).parse(await current.json()).projectId).not.toBe(
    firstBrain,
  );
}, HARNESS_BOOT_TIMEOUT_MS * 2);

afterAll(async () => {
  vi.unstubAllGlobals();
  try {
    await host?.shutdown();
  } finally {
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

async function refused(response: Response) {
  expect(response.status).toBe(421);
  const body = await response.text();
  expect(JSON.parse(body)).toMatchObject({
    code: 'BRAIN_MISMATCH',
  });
  expect(body).not.toContain('Second brain');
}

test('another brain refuses the page configuration read before returning its configuration', async () => {
  await refused(await fetch('/v1/brains/local/bootstrap'));
  expect(await fetchApiConfig()).toEqual({ status: 'error', code: 421 });
});

test('another brain refuses the typed read that names the opened brain in its path', async () => {
  const failure = await readDocument().catch(classifyPublicApiError);
  expect(failure).toMatchObject({ kind: 'brain-mismatch', status: 421 });
  expect(failure).not.toHaveProperty('content');
});

test('another brain refuses the upload and keeps its files', async () => {
  expect(await upload()).toMatchObject({ status: 421 });
  expect(await contentFiles(join(root, 'second'))).toEqual(secondFolderFiles);
  for (const file of ['sample.md', 'sample.txt'])
    expect(await readFile(join(root, 'second', file), 'utf8')).toBe('Second brain\n');
});

test('another brain refuses the asset address before returning any file bytes', async () => {
  const unknownBrain = await nativeFetch(new URL(`/v1/brains/${firstBrain}/settings`, origin), {
    headers: { [CONNECTION_TYPE_HEADER]: 'browser' },
  });
  expect(unknownBrain.status).toBe(404);
  const expected = await unknownBrain.json();
  const download = await nativeFetch(asset);
  expect(download.status).toBe(404);
  const body = await download.text();
  expect(body).not.toContain('Second brain');
  expect(JSON.parse(body)).toEqual(expected);
});

test('another brain refuses the thread socket upgrade', async () => {
  expect(await upgrade(thread)).toBe(421);
});
