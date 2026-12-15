import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProblemDetailsSchema } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, describe, expect, test } from 'vitest';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(): Promise<LocalFolderHost> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-unmatched-api-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  hosts.push(host);
  return host;
}

describe('a folder host', () => {
  test('answers an /api path it does not serve with 404 not-found naming the method and path', async () => {
    const host = await bootFolder();
    const unknown = await fetch(`${host.url}/api/does-not-exist`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('content-type')).toBe('application/problem+json');
    expect(ProblemDetailsSchema.parse(await unknown.json())).toMatchObject({
      type: 'urn:openknowledge:error:not-found',
      title: 'API endpoint not found.',
      detail: 'No handler for GET /api/does-not-exist',
    });
  });

  test('answers an unknown /v1 route with the public API not-found envelope', async () => {
    const host = await bootFolder();
    const unknown = await fetch(`${host.url}/v1/brains/local/no-such-route`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    });
    expect(unknown.status).toBe(404);
    expect(unknown.headers.get('content-type')).toContain('application/json');
    expect(await unknown.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });
});
