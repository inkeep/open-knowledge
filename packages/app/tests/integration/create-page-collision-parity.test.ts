import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { cliFetch, createTestServer, type TestServer } from './test-harness';

let root: string;
let node: TestServer;
let host: LocalFolderHost;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-create-parity-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'folder');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  [node, host] = await Promise.all([
    createTestServer(),
    startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: testAuthorityRegistryPath,
      skillsHome: join(root, 'home'),
      port: 0,
    }),
  ]);
}, HARNESS_BOOT_TIMEOUT_MS);

afterEach(async () => {
  await Promise.all([node.cleanup(), host.close()]);
  await rm(root, { recursive: true, force: true });
});

async function createPage(baseUrl: string, path: string) {
  const response = await cliFetch(`${baseUrl}/api/create-page`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ path }),
  });
  const body = (await response.json()) as { type?: string; title?: string };
  return { status: response.status, type: body.type, title: body.title };
}

const DUPLICATE = {
  status: 409,
  type: 'urn:openknowledge:error:doc-already-exists',
  title: 'File already exists.',
};

describe('creating a page whose name is taken', () => {
  test('a second create of the same file answers the same refusal on both hosts', async () => {
    for (const baseUrl of [node.baseUrl, host.url]) {
      expect((await createPage(baseUrl, 'notes.md')).status).toBe(200);
      expect(await createPage(baseUrl, 'notes.md')).toEqual(DUPLICATE);
    }
  });

  test('the store-backed host refuses another extension of a stored name with 409 on /api and /v1', async () => {
    expect((await createPage(host.url, 'notes.md')).status).toBe(200);
    expect(await createPage(host.url, 'notes.mdx')).toEqual({
      status: 409,
      type: 'urn:openknowledge:error:doc-already-exists',
      title: "A document stored as 'notes.md' already exists under a different file extension.",
    });
    const created = await cliFetch(`${host.url}/v1/brains/local/documents`, {
      method: 'POST',
      headers: { [CONNECTION_TYPE_HEADER]: 'cli', 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'notes.mdx', content: '' }),
    });
    expect(created.status).toBe(409);
    expect(await created.json()).toMatchObject({ code: 'DOC_ALREADY_EXISTS' });
  });
});
