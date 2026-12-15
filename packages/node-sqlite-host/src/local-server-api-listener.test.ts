import { realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { seedEphemeralBrainDir } from '../../server/src/single-file-open.ts';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';

const LOOPBACK_PATHS = [
  '/v1/local/metrics/agent-presence',
  '/v1/local/metrics/agent-effects',
  '/v1/local/metrics/watcher-decisions',
];
const INGRESS_READ_PATHS = ['/v1/brains/local', '/v1/local/metrics/reconciliation'];
const CLIENT_LOGS_PATH = '/v1/local/client-logs/submit';

describe('local server API over the folder host listener', () => {
  let sandbox: FolderHostSandbox | undefined;
  let previewSandbox: FolderHostSandbox | undefined;
  let served: LocalFolderHost | undefined;
  let singleFile: LocalFolderHost | undefined;

  beforeAll(async () => {
    sandbox = await makeFolderHostSandbox(
      { 'alpha.md': '# Alpha\n\nBody.\n' },
      'ok-local-api-rig-',
    );
    served = await sandbox.start();
    previewSandbox = await makeFolderHostSandbox({}, 'ok-local-api-preview-');
    const loose = join(previewSandbox.root, 'loose');
    await mkdir(loose);
    await writeFile(join(loose, 'note.md'), '# note\n');
    const session = join(previewSandbox.root, 'ok-ephemeral-session');
    seedEphemeralBrainDir(session, loose);
    singleFile = await previewSandbox.start({
      contentDir: loose,
      brainDir: session,
      ephemeral: true,
      singleDocRelPath: 'note.md',
    });
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([sandbox?.close(), previewSandbox?.close()]);
  });

  function host(): LocalFolderHost {
    if (served === undefined) throw new Error('the folder host did not boot');
    return served;
  }

  function preview(): LocalFolderHost {
    if (singleFile === undefined) throw new Error('the single-file host did not boot');
    return singleFile;
  }

  test('every local read answers a loopback client, including the loopback-only diagnostics', async () => {
    for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS]) {
      const res = await fetch(`http://127.0.0.1:${host().port}${path}`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type'), path).toContain('application/json');
      expect(res.headers.get('x-request-id'), path).not.toBeNull();
    }
  });

  test('the brain read reports the served folder', async () => {
    const res = await fetch(`http://127.0.0.1:${host().port}/v1/brains/local`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(await res.json()).toEqual({
      kind: 'local',
      id: host().localBrain.project.projectId,
      name: 'notes',
      alias: 'notes',
      description: '',
      folder: realpathSync(sandbox?.folder ?? ''),
    });
  });

  test('a rebound Host is refused before dispatch on every local read', async () => {
    for (const path of [...INGRESS_READ_PATHS, ...LOOPBACK_PATHS]) {
      const res = await rawRequest(host().port, path, { headers: { Host: 'evil.example' } });
      expect(res.status, path).toBe(403);
      expect(JSON.parse(res.body), path).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
    }
  });

  test('a bad Host on a wrong verb gets 403, never the route-not-found answer', async () => {
    const res = await rawRequest(host().port, '/v1/local/metrics/agent-presence', {
      method: 'POST',
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.allow).toBeUndefined();
  });

  test('a foreign Origin is refused before dispatch on a local read', async () => {
    const res = await fetch(`http://127.0.0.1:${host().port}/v1/local/metrics/reconciliation`, {
      headers: { 'openknowledge-connection-type': 'cli', Origin: 'https://evil.example' },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
  });

  test('a page on another site cannot get the client kind header through to a local read', async () => {
    const preflight = await fetch(
      `http://127.0.0.1:${host().port}/v1/local/metrics/reconciliation`,
      {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://evil.example',
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'openknowledge-connection-type',
        },
      },
    );
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get('access-control-allow-origin')).toBeNull();
    expect(preflight.headers.get('access-control-allow-headers')).toBeNull();
    const read = await fetch(`http://127.0.0.1:${host().port}/v1/local/metrics/reconciliation`, {
      headers: {
        Origin: 'https://evil.example',
        'Sec-Fetch-Site': 'cross-site',
        'openknowledge-connection-type': 'desktop',
      },
    });
    expect(read.status).toBe(403);
  });

  test('an allowed browser Origin gets CORS reflection on a local read', async () => {
    const res = await fetch(`http://127.0.0.1:${host().port}/v1/local/metrics/reconciliation`, {
      headers: {
        'openknowledge-connection-type': 'cli',
        Origin: `http://127.0.0.1:${host().port}`,
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${host().port}`);
    expect(res.headers.get('vary')).toContain('Origin');
  });

  test('an OPTIONS preflight answers 204 on a local path', async () => {
    const res = await fetch(`http://127.0.0.1:${host().port}${CLIENT_LOGS_PATH}`, {
      method: 'OPTIONS',
      headers: {
        'openknowledge-connection-type': 'cli',
        Origin: `http://127.0.0.1:${host().port}`,
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type',
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-origin')).toBe(`http://127.0.0.1:${host().port}`);
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
  });

  test('a forwarding header trips the proxied-request refusal on a local read', async () => {
    const res = await rawRequest(host().port, '/v1/local/metrics/reconciliation', {
      headers: { 'X-Forwarded-For': '203.0.113.7' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });

  test('ephemeral mode Host-gates the local reads too', async () => {
    const res = await rawRequest(preview().port, '/v1/local/metrics/reconciliation', {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });

  test('ephemeral mode still serves client-logs', async () => {
    const res = await fetch(`http://127.0.0.1:${preview().port}${CLIENT_LOGS_PATH}`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', 'Content-Type': 'application/json' },
      body: JSON.stringify({ entries: [{ level: 'info', message: 'preview entry' }] }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ accepted: 1 });
  });

  test('the local OpenAPI document is served on the composed listener', async () => {
    const res = await fetch(`http://127.0.0.1:${host().port}/v1/local/openapi.json`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('public, max-age=300');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });
});
