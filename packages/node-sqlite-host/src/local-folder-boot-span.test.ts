import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { spansCurrentPath } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { startLocalFolderHost } from './local-folder.ts';

interface ExportedSpan {
  readonly name: string;
  readonly status?: { readonly code?: number };
}

interface ExportedBatch {
  readonly resourceSpans?: readonly {
    readonly scopeSpans?: readonly { readonly spans?: readonly ExportedSpan[] }[];
  }[];
}

const roots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function spansIn(body: string): ExportedSpan[] {
  return body
    .trim()
    .split('\n')
    .flatMap((line) => (JSON.parse(line) as ExportedBatch).resourceSpans ?? [])
    .flatMap((resource) => resource.scopeSpans ?? [])
    .flatMap((scope) => scope.spans ?? []);
}

test('a boot that fails after the brain starts writes its errored ok.boot span to the local span file', async () => {
  vi.stubEnv('OTEL_SDK_DISABLED', undefined);
  vi.stubEnv('OK_CONSOLE_LEVEL', 'silent');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-boot-span-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  const occupied = createServer().listen(0, '127.0.0.1');
  await once(occupied, 'listening');
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  try {
    await expect(
      startLocalFolderHost({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        contentDir: folder,
        stateRoot: join(root, 'state'),
        authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
        skillsHome: join(root, 'home'),
        agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
        port: address.port,
      }),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  } finally {
    occupied.close();
  }
  const bootSpans = spansIn(
    await readFile(spansCurrentPath(folder, join(root, 'home')), 'utf8'),
  ).filter((span) => span.name === 'ok.boot');
  expect(bootSpans).toHaveLength(1);
  expect(bootSpans[0]?.status?.code).toBe(2);
});
