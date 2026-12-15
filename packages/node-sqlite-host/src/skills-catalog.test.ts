import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDocExtensions } from '@inkeep/openknowledge-server';
import { createBrainMcpHandler } from '@inkeep/openknowledge-server/brain-mcp';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { notImplemented } from '@inkeep/openknowledge-server/storage-runtime';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect, test } from 'vitest';
import { asCli } from './connection-type.test-helper.ts';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '12345678-1234-4234-8234-123456789012';

function sha256(text: string): string {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

test('the node host skill catalog lists every host folder with digests of the stored bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'skills-catalog-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  try {
    await applyLocalBrainMigrations(db);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: brainId,
    });
    const runtime = await createBrainRuntime({
      websiteTransport: { fetch: globalThis.fetch },

      docExtensions: localDocExtensions,
      storage,
      serverInstanceId: brainId,
      maxResidentDocuments: 64,
      principalResolver: localTokenResolver('skills-secret', 'local-person'),
    });
    try {
      const mcp = createBrainMcpHandler(runtime, {
        projectId: brainId,
        storage,
        assetStore: {
          put: () => notImplemented('assetStore', 'put'),
          head: () => notImplemented('assetStore', 'head'),
          delete: () => notImplemented('assetStore', 'delete'),
          get: () => notImplemented('assetStore', 'get'),
        },
        maxDocBytes: 512 * 1024,
        version: '0.0.0',
        versionFloor: null,
      });
      const client = await connectFetchMcpClient('http://project.test/mcp', (input, init) =>
        mcp(new Request(input, asCli(init)), { principal: { id: 'local-person', source: 'test' } }),
      );
      const skill = '---\nname: pdf\ndescription: Fill PDF forms.\n---\n\n# PDF\n';
      const fork = skill.replace('# PDF', '# PDF fork');
      const script = 'print("é")\n';
      const hub = '---\nname: hub-only\ndescription: Lives in the hub.\n---\n';
      const seed = (path: string, content: string) =>
        `mkdir -p "$(dirname ${path})" && cat > ${path} <<'EOF'\n${content}EOF`;
      const seeded = await client.callTool({
        name: 'exec',
        arguments: {
          command: [
            seed('.claude/skills/pdf/SKILL.md', skill),
            seed('.claude/skills/pdf/scripts/x.py', script),
            seed('.cursor/skills/pdf/SKILL.md', skill),
            seed('.cursor/skills/pdf/scripts/x.py', script),
            seed('.codex/skills/pdf/SKILL.md', fork),
            seed('.agents/skills/hub-only/SKILL.md', hub),
          ].join('\n'),
        },
      });
      expect(seeded.structuredContent).toMatchObject({ exitCode: 0 });
      await client.close();

      const listed = (await runtime.application.skills?.listServedSkills()) ?? [];
      expect(listed.map((entry) => [entry.path, entry.copies, entry.servable]).sort()).toEqual([
        ['.agents/skills/hub-only', ['.agents/skills/hub-only'], true],
        ['.claude/skills/pdf', ['.claude/skills/pdf', '.cursor/skills/pdf'], true],
        ['.codex/skills/pdf', ['.codex/skills/pdf'], true],
      ]);
      expect(listed.find((entry) => entry.path === '.claude/skills/pdf')?.files).toEqual([
        {
          path: '.claude/skills/pdf/SKILL.md',
          size: Buffer.byteLength(skill),
          digest: sha256(skill),
        },
        {
          path: '.claude/skills/pdf/scripts/x.py',
          size: Buffer.byteLength(script),
          digest: sha256(script),
        },
      ]);
      expect(listed.find((entry) => entry.path === '.codex/skills/pdf')?.files).toEqual([
        { path: '.codex/skills/pdf/SKILL.md', size: Buffer.byteLength(fork), digest: sha256(fork) },
      ]);
    } finally {
      await runtime.destroy();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);

test('skill reads carry no connection identity and read the stored head while the mirror is held behind it', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'skills-read-routing-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  let releaseMirror = () => {};
  let mirrorHeld: Promise<void> = Promise.resolve();
  try {
    await applyLocalBrainMigrations(db);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: brainId,
      headMirrorTrailingMs: 10,
      headMirrorHold: () => mirrorHeld,
    });
    const runtime = await createBrainRuntime({
      websiteTransport: { fetch: globalThis.fetch },

      docExtensions: localDocExtensions,
      storage,
      serverInstanceId: brainId,
      maxResidentDocuments: 64,
      principalResolver: localTokenResolver('skills-secret', 'local-person'),
    });
    try {
      const mcp = createBrainMcpHandler(runtime, {
        projectId: brainId,
        storage,
        assetStore: {
          put: () => notImplemented('assetStore', 'put'),
          head: () => notImplemented('assetStore', 'head'),
          delete: () => notImplemented('assetStore', 'delete'),
          get: () => notImplemented('assetStore', 'get'),
        },
        maxDocBytes: 512 * 1024,
        version: '0.0.0',
        versionFloor: null,
      });
      const identity = { principal: { id: 'local-person', source: 'test' } } as const;
      const writer = { 'openknowledge-session-id': 'skill-writer' };
      const rpc = async (method: string, params: object, headers: Record<string, string> = {}) => {
        const response = await mcp(
          new Request('http://project.test/mcp', {
            method: 'POST',
            headers: {
              'openknowledge-connection-type': 'cli',
              'content-type': 'application/json',
              accept: 'application/json, text/event-stream',
              ...headers,
            },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          }),
          identity,
        );
        const text = await response.text();
        return JSON.parse(
          text.startsWith('event:') ? text.slice(text.indexOf('data: ') + 6) : text,
        );
      };
      const exec = async (command: string, headers: Record<string, string> = {}) =>
        (await rpc('tools/call', { name: 'exec', arguments: { command } }, headers)).result
          .structuredContent as { exitCode: number; stdout: string };
      const path = '.claude/skills/pdf/SKILL.md';
      const uri = `skill://${brainId}/${path}`;
      const before = '---\nname: pdf\ndescription: Fill PDF forms.\n---\n\n# Before\n';
      const after = before.replace('# Before', '# After');
      const write = (content: string) =>
        `mkdir -p .claude/skills/pdf && cat > ${path} <<'EOF'\n${content}EOF`;
      const served = async (headers: Record<string, string> = {}) => ({
        get: (await rpc('skills/get', { uri }, headers)).result.skill.resources[0].digest,
        read: (await rpc('resources/read', { uri }, headers)).result.contents[0].text,
      });

      expect(await exec(write(before.replace('# Before', '# Seed')))).toMatchObject({
        exitCode: 0,
      });
      expect(await exec(`cat ${path} > /dev/null && ${write(before)}`)).toMatchObject({
        exitCode: 0,
      });
      await expect
        .poll(
          async () => {
            const mirrored = await runtime.application.documentCorpusReadService.readMirroredHead(
              '.claude/skills/pdf/SKILL',
            );
            return mirrored.ok ? mirrored.content : undefined;
          },
          { timeout: 10_000 },
        )
        .toBe(before);

      ({ promise: mirrorHeld, resolve: releaseMirror } = Promise.withResolvers<void>());
      expect(await exec(`cat ${path} > /dev/null && ${write(after)}`, writer)).toMatchObject({
        exitCode: 0,
      });
      expect((await exec(`cat ${path}`, writer)).stdout).toBe(after);
      expect((await exec(`cat ${path}`)).stdout).toBe(before);
      for (const headers of [writer, {}])
        expect(await served(headers)).toEqual({ get: sha256(after), read: after });
      expect(await storage.collaborationPersistence.drain?.(50, { stop: false })).toBe(false);

      releaseMirror();
      await expect
        .poll(async () => (await exec(`cat ${path}`)).stdout, { timeout: 10_000 })
        .toBe(after);
      expect(await served()).toEqual({ get: sha256(after), read: after });
      expect(await storage.collaborationPersistence.drain?.(5_000, { stop: false })).toBe(true);
    } finally {
      releaseMirror();
      await runtime.destroy();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 120_000);
