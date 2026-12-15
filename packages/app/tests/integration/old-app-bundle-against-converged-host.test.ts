import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER, okBrainLogsDir } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import type { ProviderPool } from '../../src/editor/provider-pool';
import { refreshServerInfo } from '../../src/lib/server-info-refresh';
import { __resetStoresWrittenByServerInfoForTests } from '../../src/lib/server-info-refresh.test-helper';
import { classifyProtocolDrift } from '../../src/lib/server-protocol-store';
import {
  observeServerVersion,
  type ServerVersionChange,
  subscribeServerVersionChange,
} from '../../src/lib/server-version-store';

const OLDER_SERVER = { runtimeVersion: '0.88.5', protocolVersion: PROTOCOL_VERSION };

const OLD_BUNDLE_WRITES = [
  { method: 'PUT', path: '/api/template', body: { path: 'notes', content: '# Template\n' } },
  { method: 'POST', path: '/api/saved-theme', body: { name: 'old-bundle', theme: {} } },
  { method: 'POST', path: '/api/doc-notices/dismiss', body: { docName: 'welcome' } },
  {
    method: 'POST',
    path: '/api/sync/resolve-conflict',
    body: { path: 'welcome.md', resolution: 'ours' },
  },
] as const;

let root: string;
let folder: string;
let host: LocalFolderHost;

beforeAll(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-old-app-bundle-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
    port: 0,
  });
}, 60_000);

afterAll(async () => {
  await host?.close();
  await rm(root, { recursive: true, force: true });
});

afterEach(() => {
  __resetStoresWrittenByServerInfoForTests();
});

function poolStub(): ProviderPool {
  return {
    setExpectedServerInstanceId: () => undefined,
    setRecoveryDocumentCreation: () => undefined,
    observeDiskAckBatch: () => undefined,
  } as unknown as ProviderPool;
}

async function treeSnapshot(
  directory: string,
  excludedDirectory: string,
): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      const rel = relative(directory, path);
      if (path === excludedDirectory) continue;
      if (entry.isDirectory()) {
        snapshot[`${rel}/`] = 'dir';
        await walk(path);
      } else if (entry.isFile()) {
        snapshot[rel] = createHash('sha256')
          .update(await readFile(path))
          .digest('hex');
      }
    }
  };
  await walk(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  return snapshot;
}

describe('an app bundle loaded from an older server, still open against the converged host', () => {
  test('its runtime-version check reports the drift with the host version and no protocol drift', async () => {
    const changes: ServerVersionChange[] = [];
    observeServerVersion(OLDER_SERVER);
    const unsubscribe = subscribeServerVersionChange((change) => changes.push(change));
    try {
      expect(await refreshServerInfo(poolStub(), host.url)).toBe('answered');
    } finally {
      unsubscribe();
    }

    const info = (await (await fetch(`${host.url}/api/server-info`)).json()) as {
      runtimeVersion?: string;
      protocolVersion?: number;
    };
    expect(changes).toEqual([
      {
        loaded: OLDER_SERVER,
        current: {
          runtimeVersion: info.runtimeVersion ?? null,
          protocolVersion: info.protocolVersion ?? null,
        },
        drifted: true,
      },
    ]);
    expect(info.runtimeVersion).not.toBe(OLDER_SERVER.runtimeVersion);
    expect(classifyProtocolDrift(info.protocolVersion ?? null)).toBe('match');
  });

  test.each(OLD_BUNDLE_WRITES)(
    '$method $path, which the host does not serve, writes nothing',
    async ({ method, path, body }) => {
      await host.opening;
      const home = join(root, 'home');
      const diagnosticDirectory = okBrainLogsDir(folder, home);
      const localRuntimeDirectory = join(folder, '.openknowledge', 'local');
      const before = {
        folder: await treeSnapshot(folder, localRuntimeDirectory),
        home: await treeSnapshot(home, diagnosticDirectory),
      };

      const response = await fetch(`${host.url}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      await response.body?.cancel();
      expect(response.ok, `${method} ${path} answered ${response.status}`).toBe(false);

      expect({
        folder: await treeSnapshot(folder, localRuntimeDirectory),
        home: await treeSnapshot(home, diagnosticDirectory),
      }).toEqual(before);
    },
  );
});
