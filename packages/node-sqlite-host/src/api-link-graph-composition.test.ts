import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let normal: FolderHostRig;
let ephemeral: FolderHostRig;

beforeAll(async () => {
  normal = await bootFolderHostRig({
    'alpha.md': '# Alpha\n\nLinks to [[beta]].\n',
    'beta.md': '# Beta\n\nBody.\n',
  });
  ephemeral = await bootFolderHostRig(
    { 'note.md': '# note\n' },
    { ephemeral: true, singleDocRelPath: 'note.md' },
  );
}, 60_000);

afterAll(async () => {
  await Promise.allSettled([normal?.close(), ephemeral?.close()]);
});

const LINKS = '/v1/brains/local/links';
const TAGS = '/v1/brains/local/tags';
const BACKLINKS = `${LINKS}/backlinks?path=beta.md`;

function jsonQuery(body: unknown): RequestInit {
  return {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  };
}

describe('link and tag procedures over the composed listener', () => {
  test('every link and tag procedure answers JSON with a request id', async () => {
    for (const [path, init] of [
      [BACKLINKS, {}],
      [`${LINKS}/backlink-counts`, jsonQuery({ paths: ['alpha.md', 'beta.md'] })],
      [`${LINKS}/forward?path=alpha.md`, {}],
      [`${LINKS}/graph`, {}],
      [`${LINKS}/dead`, jsonQuery({})],
      [`${LINKS}/orphans`, {}],
      [`${LINKS}/hubs`, {}],
      [TAGS, {}],
      [`${TAGS}/documents?name=some-tag`, {}],
    ] as const) {
      const res = await fetch(`${normal.url}${path}`, asCli(init));
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toBe('application/json');
      expect(res.headers.get('x-request-id'), path).not.toBeNull();
    }
  });

  test('the typed client reads the indexed graph', async () => {
    const api = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: `${normal.url}`,
    });
    const { items } = await api.brains.links.backlinks.list({
      brainId: 'local',
      path: 'beta.md',
    });
    expect(items.map((entry) => entry.path)).toEqual(['alpha.md']);
    const { counts } = await api.brains.links.backlinkCounts.get({
      brainId: 'local',
      paths: ['alpha.md', 'beta.md'],
    });
    expect(counts).toEqual({ 'alpha.md': 0, 'beta.md': 1 });
  });

  test('a tag lookup without a name is a bad request under the typed envelope', async () => {
    const empty = await fetch(`${normal.url}${TAGS}/documents?name=`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(empty.status).toBe(400);
    expect(empty.headers.get('content-type')).toBe('application/json');
    expect(await empty.json()).toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('foreign Origin is refused before dispatch', async () => {
    const res = await fetch(`${normal.url}${BACKLINKS}`, {
      headers: { 'openknowledge-connection-type': 'cli', Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
    const body = (await res.json()) as { code?: string; items?: unknown };
    expect(body.code).toBe('INVALID_ORIGIN');
    expect(body.items).toBeUndefined();
  });

  test('any forwarding header trips the proxied-request refusal', async () => {
    const res = await rawRequest(normal.port, BACKLINKS, {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    expect(res.status).toBe(403);
    const body = JSON.parse(res.body) as { code?: string; message?: string };
    expect(body.code).toBe('HOST_NOT_ALLOWED');
    expect(body.message).toContain('Proxied request refused');
  });

  test('read posture parity: a rebound Host is refused in normal mode', async () => {
    const res = await rawRequest(normal.port, BACKLINKS, {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });

  test('ephemeral mode Host-gates the link reads too', async () => {
    const res = await rawRequest(ephemeral.port, `${LINKS}/backlinks?path=note.md`, {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });
});
