import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect, test } from 'vitest';
import { startNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '12345678-1234-4234-8234-123456789012';

test('an exec whose commit fails partway leaves later writes on the open brain committed', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'exec-commit-fault-'));
  const databasePath = join(directory, 'project.sqlite');
  const brain = await startNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId,
    principalResolver: localTokenResolver('fault-secret', 'local-person'),
  });
  const exec = async (command: string) => {
    const response = await brain.fetch(
      new Request('http://127.0.0.1/mcp', {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          authorization: 'Bearer fault-secret',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'exec',
          method: 'tools/call',
          params: { name: 'exec', arguments: { command } },
        }),
      }),
    );
    const text = await response.text();
    return JSON.parse(text.slice(text.indexOf('data: ') + 'data: '.length)).result
      .structuredContent as { exitCode: number; error?: { message: string } };
  };
  const onSide = async <T>(work: (db: ReturnType<typeof openNodeSqliteDb>) => Promise<T>) => {
    const db = openNodeSqliteDb(databasePath, { fileMustExist: true });
    try {
      return await work(db);
    } finally {
      db.close();
    }
  };
  const liveFolders = () =>
    onSide(async (db) =>
      (
        await db.query<{ name: string }>(
          'SELECT name FROM folders WHERE deleted_at IS NULL ORDER BY name',
        )
      ).rows.map((row) => row.name),
    );
  try {
    expect((await exec('mkdir -p fa/x && echo hi > fa/x/p.md')).exitCode).toBe(0);
    await onSide((db) =>
      db.query(
        "CREATE TRIGGER exec_fault BEFORE UPDATE OF deleted_at ON folders WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL AND OLD.name = 'x' BEGIN SELECT RAISE(ABORT, 'injected folder delete failure'); END",
      ),
    );
    const faulted = await exec('rm -rf fa');
    expect(faulted.exitCode).toBe(1);
    expect(faulted.error?.message).toContain('injected folder delete failure');
    expect(await liveFolders()).toEqual(['fa', 'x']);

    await onSide((db) => db.query('DROP TRIGGER exec_fault'));
    expect((await exec('mkdir -p probe-dir')).exitCode).toBe(0);
    expect(await liveFolders()).toEqual(['fa', 'probe-dir', 'x']);
    expect((await exec('rm -rf fa')).exitCode).toBe(0);
    expect(await liveFolders()).toEqual(['probe-dir']);
  } finally {
    await brain.close();
    await rm(directory, { recursive: true, force: true });
  }
}, 60_000);
