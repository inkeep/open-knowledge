import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { WriterActor } from '@inkeep/openknowledge-server/storage-runtime';
import { afterEach, expect, test } from 'vitest';
import { openLocalBrainRuntime } from './runtime.ts';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const AGENT_SESSION = 'agent-session-1';

function agentWriter(principalId: string): WriterActor {
  return {
    principalId,
    clientId: null,
    connectionType: 'desktop_acp_mcp',
    sessionId: 'thread-1',
    sessionName: 'claude-acp',
  };
}

async function folderWithClaims(claimed: (relPath: string) => boolean) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-agent-credit-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'content');
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, 'claimed.md'), '# Claimed\n');
  await writeFile(join(folder, 'unclaimed.md'), '# Unclaimed\n');
  let principalId = 'unknown';
  const runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot: join(root, 'state'),
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: () => undefined,
    attributeChange: (relPath: string) =>
      claimed(relPath)
        ? { principal: AGENT_SESSION, session: AGENT_SESSION, writer: agentWriter(principalId) }
        : undefined,
  });
  cleanups.push(() => runtime.close());
  principalId = runtime.principal?.id ?? principalId;
  await runtime.files.reconcile();
  const latestUpdate = async (relPath: string) => {
    const docId = runtime.storage.docRegistry.idForPath(storedDocumentPath(relPath));
    return (
      await runtime.project.db.query<{
        session: string;
        actor_connection_type: string | null;
        actor_session_id: string | null;
        actor_session_name: string | null;
      }>(
        'SELECT session, actor_connection_type, actor_session_id, actor_session_name FROM doc_updates WHERE doc_id = ? ORDER BY seq DESC LIMIT 1',
        [docId],
      )
    ).rows[0];
  };
  const latestCatalogEvent = async (relPath: string, op: string) => {
    const docId = runtime.storage.docRegistry.idForPath(storedDocumentPath(relPath));
    return (
      await runtime.project.db.query<{ session: string; actor_connection_type: string | null }>(
        'SELECT session, actor_connection_type FROM catalog_events WHERE doc_id = ? AND op = ? ORDER BY actor_timestamp DESC LIMIT 1',
        [docId, op],
      )
    ).rows[0];
  };
  return { folder, runtime, latestUpdate, latestCatalogEvent };
}

test('a folder change to a path an agent claimed is credited to that agent, not the file system', async () => {
  const { folder, runtime, latestUpdate } = await folderWithClaims((relPath) =>
    ['claimed.md', 'created.md'].includes(relPath),
  );

  await writeFile(join(folder, 'claimed.md'), '# Claimed\n\nThe agent wrote this.\n');
  await writeFile(join(folder, 'unclaimed.md'), '# Unclaimed\n\nSomeone else wrote this.\n');
  await writeFile(join(folder, 'created.md'), '# Created by the agent\n');
  expect((await runtime.files.reconcile()).conflicts).toEqual([]);

  const agentCredit = {
    session: AGENT_SESSION,
    actor_connection_type: 'desktop_acp_mcp',
    actor_session_id: 'thread-1',
    actor_session_name: 'claude-acp',
  };
  expect(await latestUpdate('claimed.md')).toEqual(agentCredit);
  expect(await latestUpdate('created.md')).toEqual(agentCredit);
  expect(await latestUpdate('unclaimed.md')).toMatchObject({
    session: `filesync:${runtime.project.bindingId}`,
    actor_connection_type: 'folder_sync',
  });
});

test('a move and a delete of paths an agent claimed are credited to that agent', async () => {
  const { folder, runtime, latestCatalogEvent } = await folderWithClaims((relPath) =>
    ['claimed.md', 'moved.md'].includes(relPath),
  );
  const movedId = runtime.storage.docRegistry.idForPath(storedDocumentPath('claimed.md'));

  await rename(join(folder, 'claimed.md'), join(folder, 'moved.md'));
  expect((await runtime.files.reconcile()).conflicts).toEqual([]);
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('moved.md'))).toBe(movedId);
  expect(await latestCatalogEvent('moved.md', 'rename')).toEqual({
    session: AGENT_SESSION,
    actor_connection_type: 'desktop_acp_mcp',
  });

  await rm(join(folder, 'moved.md'));
  expect((await runtime.files.reconcile()).conflicts).toEqual([]);
  const deleted = (
    await runtime.project.db.query<{ session: string; actor_connection_type: string | null }>(
      'SELECT session, actor_connection_type FROM catalog_events WHERE doc_id = ? AND op = ? LIMIT 1',
      [movedId, 'delete'],
    )
  ).rows[0];
  expect(deleted).toEqual({ session: AGENT_SESSION, actor_connection_type: 'desktop_acp_mcp' });
});

test('a created file names one author for its create and its first content', async () => {
  let asked = 0;
  const { folder, runtime, latestUpdate, latestCatalogEvent } = await folderWithClaims(
    (relPath) => relPath === 'expiring.md' && asked++ === 0,
  );

  await writeFile(join(folder, 'expiring.md'), '# Claim expires mid-create\n');
  expect((await runtime.files.reconcile()).conflicts).toEqual([]);

  expect(asked).toBeGreaterThan(0);
  const created = await latestCatalogEvent('expiring.md', 'create');
  const content = await latestUpdate('expiring.md');
  expect(created).toBeDefined();
  expect(content?.session).toBe(created?.session);
  expect(content?.actor_connection_type).toBe(created?.actor_connection_type);
});
