import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { getLocalDir, isProcessAlive, readServerLock } from '@inkeep/openknowledge-server';
import { liveEndpointFromLock } from '../../../src/mcp/shared/server-url.ts';

export interface SkewSandbox {
  readonly root: string;
  readonly folder: string;
  readonly cleanup: () => Promise<void>;
}

export async function createSkewSandbox(
  prefix: string,
  files: Readonly<Record<string, string>> = {},
  options: { readonly openKnowledgeConfig?: boolean } = {},
): Promise<SkewSandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(folder, { recursive: true });
  if (options.openKnowledgeConfig !== false) {
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  }
  for (const [path, content] of Object.entries({ 'welcome.md': '# Welcome\n', ...files })) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  return { root, folder, cleanup: () => rm(root, { recursive: true, force: true }) };
}

export interface RequestLog {
  readonly calls: string[];
  matching(pattern: RegExp): string[];
}

export function recordRequests(httpServer: Server, calls: string[] = []): RequestLog {
  httpServer.on('request', (request, response) => {
    const path = (request.url ?? '').split('?')[0];
    response.on('finish', () => {
      calls.push(`${request.method} ${path} ${response.statusCode}`);
    });
  });
  return {
    calls,
    matching: (pattern) => calls.filter((call) => pattern.test(call)),
  };
}

export interface SkewHost {
  readonly url: string;
  readonly close: () => Promise<void>;
}

function once(close: () => Promise<void>): () => Promise<void> {
  let closing: Promise<void> | undefined;
  return () => {
    closing ??= close();
    return closing;
  };
}

export interface BootedSkewHost {
  readonly host: SkewHost;
  readonly log: RequestLog;
  readonly port: number;
  readonly lockDir: string;
}

export async function bootConvergedHost(
  sandbox: SkewSandbox,
  options: Pick<LocalFolderHostOptions, 'host' | 'holdPublication'> = {},
): Promise<BootedSkewHost & { readonly folderHost: LocalFolderHost }> {
  const folderHost = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: sandbox.folder,
    stateRoot: join(sandbox.root, 'state'),
    authorityRegistryPath: join(sandbox.root, 'authority', 'registry.sqlite'),
    skillsHome: join(sandbox.root, 'home'),
    agentThreads: { globalDir: join(sandbox.root, 'home', '.openknowledge') },
    ...options,
    port: 0,
  });
  return {
    folderHost,
    host: { url: folderHost.url, close: once(() => folderHost.close()) },
    log: recordRequests(folderHost.httpServer),
    port: folderHost.port,
    lockDir: folderHost.lockDir,
  };
}

export async function writeDocument(
  brainDir: string,
  document: { readonly path: string; readonly content: string; readonly position?: 'replace' },
): Promise<{ readonly ok: boolean; readonly text: string }> {
  const resolved = liveEndpointFromLock(readServerLock(getLocalDir(brainDir)), isProcessAlive);
  if (resolved === undefined) throw new Error('No OpenKnowledge server is running.');
  const brain = `${resolved.url.replace(/\/mcp$/, '')}/v1/brains/local`;
  const path = `${document.path}.md`;
  const headers = { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' };
  const found = await fetch(`${brain}/documents/content?${new URLSearchParams({ path })}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const response =
    found.status === 404
      ? await fetch(`${brain}/documents`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ path, content: document.content }),
        })
      : await fetch(
          `${brain}/documents/${((await found.json()) as { document: { id: string } }).document.id}/content/write`,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              content: document.content,
              mode: document.position ?? 'replace',
            }),
          },
        );
  return { ok: response.ok, text: await response.text() };
}

const BRAIN_STATE_DIR = join('.openknowledge', 'local');

export async function folderSnapshot(
  folder: string,
  options: { readonly everything?: boolean } = {},
): Promise<Record<string, string>> {
  const snapshot: Record<string, string> = {};
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      const rel = relative(folder, path);
      if (options.everything !== true && (rel === BRAIN_STATE_DIR || rel === '.git')) continue;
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
  await walk(folder);
  return snapshot;
}

export async function until<T>(
  read: () => T | undefined | Promise<T | undefined>,
  what: string,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
  }
}
