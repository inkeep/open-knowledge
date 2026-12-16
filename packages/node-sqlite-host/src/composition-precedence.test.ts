import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebSocket } from 'ws';
import type { ProcessLockMetadata } from '../../server/src/process-lock.ts';
import { parseProblem } from '../../server/src/synthetic-http.test-helper.ts';
import { brainListingUrl } from './files-listing.test-helper.ts';
import {
  bootFolderHostRig,
  type FolderHostRig,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';

let normal: FolderHostRig;

beforeAll(async () => {
  normal = await bootFolderHostRig();
}, 60_000);

afterAll(async () => {
  await normal?.close();
});

describe('route dispatch and precedence — normal mode (no React shell)', () => {
  test('known API route answers JSON on the composed port', async () => {
    const res = await fetch(`${normal.url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  test('unknown /api path 404s from the API dispatcher, with the API-specific body', async () => {
    const res = await fetch(`${normal.url}/api/definitely-not-a-route`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toBe('application/problem+json');
    const body = parseProblem(await res.text());
    expect(body.type).toBe('urn:openknowledge:error:not-found');
    expect(body.title).toBe('API endpoint not found.');
  });

  test('route matching is exact: a trailing slash misses the route table', async () => {
    const res = await fetch(`${normal.url}/api/create-page/`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    const body = parseProblem(await res.text());
    expect(body.title).toBe('API endpoint not found.');
  });

  test('route matching is case-sensitive: /API/* is not API traffic and falls to static 404', async () => {
    const res = await fetch(`${normal.url}/API/config`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('API endpoint not found.');
  });

  test('unknown non-API path 404s when no shell is mounted', async () => {
    const res = await fetch(`${normal.url}/definitely/not/here`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
  });

  test('/brain-mcp is mounted at the exact path only', async () => {
    const exact = await fetch(`${normal.url}/brain-mcp`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'OPTIONS',
    });
    expect(exact.status).toBe(204);

    const slash = await fetch(`${normal.url}/brain-mcp/`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'OPTIONS',
    });
    expect(slash.status).toBe(404);
  });

  test('wrong method on a declared-method route yields 405 with an Allow header, before body read', async () => {
    const res = await fetch(`${normal.url}/api/create-page`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'GET',
    });
    expect(res.status).toBe(405);
    expect(res.headers.get('allow')).toBe('POST');
    const body = parseProblem(await res.text());
    expect(body.type).toBe('urn:openknowledge:error:method-not-allowed');
  });

  test('a live /collab WebSocket connects through the composed upgrade path', async () => {
    const ws = new WebSocket(`${normal.url.replace('http:', 'ws:')}/collab`);
    const outcome = await new Promise<'open' | Error>((resolvePromise) => {
      ws.on('open', () => resolvePromise('open'));
      ws.on('error', resolvePromise);
    });
    expect(outcome).toBe('open');
    ws.close();
    await new Promise<void>((resolvePromise) => ws.on('close', () => resolvePromise()));
  });

  test('server.lock advertises the one-URL contract: url present, agreeing with port, no ui surface', () => {
    const lock = JSON.parse(
      readFileSync(resolve(normal.host.lockDir, 'server.lock'), 'utf-8'),
    ) as Partial<ProcessLockMetadata>;
    expect(lock.port).toBe(normal.port);
    expect(typeof lock.url).toBe('string');
    expect(new URL(lock.url as string).port).toBe(String(normal.port));
    expect(lock.capabilities).toContain('http');
    expect(lock.capabilities).toContain('ws');
    expect(lock.capabilities).not.toContain('ui');
  });
});

describe('desktop-shape composition (React shell mounted)', () => {
  let desktop: FolderHostRig;

  beforeAll(async () => {
    const sandbox = await makeFolderHostSandbox();
    try {
      const shellDistDir = resolve(sandbox.root, 'dist');
      mkdirSync(shellDistDir, { recursive: true });
      writeFileSync(
        resolve(shellDistDir, 'index.html'),
        '<!DOCTYPE html><html><body data-test="shell">ok</body></html>',
        'utf-8',
      );
      const host = await sandbox.start({ reactShellDistDir: shellDistDir });
      desktop = { ...sandbox, host, url: host.url, port: host.port };
    } catch (error) {
      await sandbox.close();
      throw error;
    }
  }, 60_000);

  afterAll(async () => {
    await desktop?.close();
  });

  test('server.lock advertises the ui surface iff this process mounts the React shell', () => {
    const lock = JSON.parse(
      readFileSync(resolve(desktop.host.lockDir, 'server.lock'), 'utf-8'),
    ) as Partial<ProcessLockMetadata>;
    expect(lock.capabilities).toEqual(['http', 'ws', 'ui', 'v1-brain-families']);
    expect(typeof lock.url).toBe('string');
    expect(new URL(lock.url as string).port).toBe(String(desktop.port));
  });

  test('SPA fallback does not shadow /brain-mcp or /api', async () => {
    const deep = await fetch(`${desktop.url}/some/deep/route`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(deep.status).toBe(200);
    expect(await deep.text()).toContain('data-test="shell"');

    const mcp = await fetch(`${desktop.url}/brain-mcp`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'OPTIONS',
    });
    expect(mcp.status).toBe(204);

    const api = await fetch(`${desktop.url}/api/definitely-not-a-route`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(api.status).toBe(404);
    expect(api.headers.get('content-type')).toBe('application/problem+json');
  });
});

describe('readiness and shutdown over the composed listener', () => {
  test('a document-list request racing async init never sees a false-empty index', async () => {
    const booted = await bootFolderHostRig({ 'docs/seeded-note.md': '# seeded\n' });
    try {
      const res = await fetch(brainListingUrl(booted.port), {
        headers: { 'openknowledge-connection-type': 'cli' },
        signal: AbortSignal.timeout(75_000),
      });
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('seeded-note');
    } finally {
      await booted.close();
    }
  }, 90_000);

  test('destroy() drains a live collab WebSocket, closes the listener, and marks server.lock draining', async () => {
    const booted = await bootFolderHostRig();
    try {
      const ws = new WebSocket(`${booted.url.replace('http:', 'ws:')}/collab`);
      await new Promise<void>((resolvePromise, reject) => {
        ws.on('open', () => resolvePromise());
        ws.on('error', reject);
      });

      const wsClosed = new Promise<void>((resolvePromise) =>
        ws.on('close', () => resolvePromise()),
      );

      const lockPath = resolve(booted.host.lockDir, 'server.lock');
      expect(existsSync(lockPath)).toBe(true);

      await booted.host.close();

      await wsClosed;
      expect(booted.host.httpServer.listening).toBe(false);
      expect(existsSync(lockPath)).toBe(true);
      const lock = JSON.parse(readFileSync(lockPath, 'utf-8')) as { draining?: boolean };
      expect(lock.draining).toBe(true);
    } finally {
      await booted.close();
    }
  }, 30_000);
});
