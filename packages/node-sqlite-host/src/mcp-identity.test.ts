import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

test.each(['legacy', 'modern'] as const)(
  'direct %s MCP uses the client name it gave, and explicit names win',
  async (era) => {
    const directory = await mkdtemp(join(tmpdir(), 'ok-id-'));
    const databasePath = join(directory, 'project.sqlite');
    const host = await bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId: '12345678-1234-4234-8234-123456789012',
      principalResolver: localTokenResolver('identity-secret', 'local-person'),
    });
    try {
      for (const name of [undefined, 'mcp', 'explicit']) {
        const client = await connectFetchMcpClient(
          `${host.url}/mcp`,
          (input, init) => {
            const headers = new Headers(init?.headers);
            if (!headers.has('openknowledge-connection-type'))
              headers.set('openknowledge-connection-type', 'cli');
            headers.set('authorization', 'Bearer identity-secret');
            if (name !== undefined) headers.set('openknowledge-session-name', name);
            return fetch(input, {
              ...init,
              headers,
            });
          },
          { era },
        );
        try {
          const result = await client.callTool({
            name: 'exec',
            arguments: {
              command: `printf "$OK_AGENT/$OK_SESSION" > ${name ?? 'fallback'}.md; cat ${name ?? 'fallback'}.md`,
            },
          });
          expect(result.structuredContent).toMatchObject({
            stdout: `agent-${name ?? 'fetch-test-client'}/`,
            exitCode: 0,
          });
        } finally {
          await client.close();
        }
      }
      const db = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          db
            .prepare(
              "SELECT actor_session_name FROM doc_updates WHERE session LIKE 'mcp-%' ORDER BY rowid",
            )
            .all()
            .map((row) => row.actor_session_name),
        ).toEqual(['fetch-test-client', 'mcp', 'explicit']);
      } finally {
        db.close();
      }
    } finally {
      await host.close();
      await rm(directory, { recursive: true, force: true });
    }
  },
);
