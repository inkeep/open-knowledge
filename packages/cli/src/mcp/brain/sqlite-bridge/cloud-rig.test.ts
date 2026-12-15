import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { startCloudRig } from '../../../../../../test-support/cloud-rig.test-helper.ts';
import { createLocalFolderBrain } from '../../../background-host/testing/local-folder-brain.test-helper.ts';
import { cloudTestToken } from '../cloud-token.test-helper.ts';
import { createSqliteBrains } from './brains.ts';
import { createCloudBrains } from './cloud.ts';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function rigged(pinned?: string) {
  const cloud = await loadFederatedMcpFetch('0.0.0');
  const served: string[] = [];
  const rig = await startCloudRig(async (request) =>
    cloud(request, await request.clone().json(), {
      list: async () => [{ id: 'cloud-wine', scope: 'acme', name: 'wine' }],
      call: async (brain, call) => {
        served.push(`${brain.id}:${call.tool}`);
        const error = { code: 'served', message: `served ${brain.id}` };
        return {
          content: [{ type: 'text', text: JSON.stringify({ error }) }],
          structuredContent: { error },
          isError: true,
        };
      },
    }),
  );
  cleanups.push(() => rig.close());
  const root = await mkdtemp(join(tmpdir(), 'ok-cloud-rig-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await createLocalFolderBrain('notes', { stateRoot: root });
  writeFederatedMcpPointer(root, {
    resource: `${rig.origin}/mcp`,
    issuer: `${rig.origin}/auth`,
    keyringService: 'openknowledge-cloud-host',
  });
  const brains = createSqliteBrains({
    startupCwd: root,
    ...(pinned === undefined ? {} : { pinned }),
    brainsRoot: join(root, 'brains'),
    cloud: createCloudBrains({
      home: root,
      fetch,
      readToken: async () => cloudTestToken('user'),
      openSignIn: async () => false,
    }),
  });
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const exec = async (brain = 'acme/wine') =>
    (await client.callTool({
      name: 'exec',
      arguments: { brain, command: 'ls' },
    })) as {
      isError?: boolean;
      structuredContent?: unknown;
    };
  return { rig, served, client, exec, brains };
}

function expectCloudOffline(result: { isError?: boolean; structuredContent?: unknown }) {
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: 'cloud-offline', retryable: true },
  });
}

test('a reachable Cloud forwards the call', async () => {
  const { served, exec } = await rigged();
  expect(JSON.stringify(await exec())).toContain('served');
  expect(served).toEqual(['cloud-wine:exec']);
});

test('a Cloud that went down answers cloud-offline and nothing is sent', async () => {
  const { rig, served, client, exec } = await rigged();
  await client.callTool({ name: 'brains', arguments: {} });
  await rig.set('down');
  expectCloudOffline(await exec());
  expect(served).toEqual([]);
  await rig.set('up');
  expect(JSON.stringify(await exec())).toContain('served');
});

test('a locally pinned short name still runs when the Cloud exact lookup is offline', async () => {
  const { rig, served, brains } = await rigged('this-device/notes');
  await rig.set('down');
  expect(await brains.resolve?.('notes')).toMatchObject({
    ok: true,
    project: { name: 'notes', scope: 'this-device' },
  });
  expect(served).toEqual([]);
});

test('mutant control: the offline expectation fails when the Cloud is actually up', async () => {
  const { client, exec } = await rigged();
  await client.callTool({ name: 'brains', arguments: {} });
  const online = await exec();
  expect(() => expectCloudOffline(online)).toThrow();
});

test('a Cloud floor above this app version refuses the call as client-outdated', async () => {
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('OK_RELEASE_VERSION', '0.80.0-cloud.1');
  const { rig, served, client, exec } = await rigged();
  await client.callTool({ name: 'brains', arguments: {} });
  rig.setFloor('0.90.0');
  const refused = JSON.stringify(await exec());
  expect(refused).toContain('is older than this Cloud brain supports (0.90.0');
  expect(refused).toContain(
    'run `openknowledge-cloud update`, or download it from https://openknowledge.ai/download/cloud',
  );
  expect(refused).not.toContain('run `openknowledge update`');
  expect(served).toEqual([]);
  rig.setFloor(null);
  expect(JSON.stringify(await exec())).toContain('served');
});

test('a Cloud that accepts but never answers is cut off at the list deadline and local brains stay listed', async () => {
  const { rig, client } = await rigged();
  await rig.set('stall');
  const started = Date.now();
  const listed = JSON.stringify(await client.callTool({ name: 'brains', arguments: {} }));
  expect(Date.now() - started).toBeLessThan(15_000);
  expect(listed).toContain('this-device/notes');
  expect(listed).toContain('Cloud brains are not listed');
  expect(rig.requests.length).toBeGreaterThan(0);
}, 30_000);

test('a Cloud brain named while the Cloud is down from a fresh start answers cloud-offline', async () => {
  const { rig, served, exec } = await rigged();
  await rig.set('down');
  expectCloudOffline(await exec());
  expect(served).toEqual([]);
});

test('with the Cloud up, a Cloud name that does not exist is still unknown-brain', async () => {
  const { client } = await rigged();
  const missing = JSON.stringify(
    await client.callTool({ name: 'exec', arguments: { brain: 'acme/nothing', command: 'ls' } }),
  );
  expect(missing).toContain('unknown-brain');
  expect(missing).not.toContain('cloud-offline');
});
