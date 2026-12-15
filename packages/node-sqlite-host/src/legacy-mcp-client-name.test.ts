import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { expect, test } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

test('a legacy MCP client on a folder brain that sends a connection ID but drops the session ID is credited to its connection with no client name', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-legacy-name-'));
  const databasePath = join(directory, 'project.sqlite');
  try {
    const host = await bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId: '22345678-1234-4234-8234-123456789012',
      principalResolver: localTokenResolver('legacy-name-secret', 'local-person'),
    });
    try {
      const client = await connectFetchMcpClient(
        `${host.url}/mcp`,
        (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('authorization', 'Bearer legacy-name-secret');
          headers.set('openknowledge-session-id', 'legacy-chat-1');
          headers.delete('mcp-session-id');
          return fetch(input, { ...init, headers });
        },
        { name: 'codex' },
      );
      try {
        const result = await client.callTool({
          name: 'exec',
          arguments: { command: 'printf "hello\\n" > legacy-named.md' },
        });
        expect(result.structuredContent).toMatchObject({ exitCode: 0 });
      } finally {
        await client.close();
      }
    } finally {
      await host.close();
    }
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        db
          .prepare(
            "SELECT DISTINCT actor_session_id, actor_session_name FROM doc_updates WHERE session LIKE 'mcp-%'",
          )
          .all()
          .map((row) => ({ ...row })),
      ).toEqual([{ actor_session_id: 'legacy-chat-1', actor_session_name: null }]);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a legacy MCP client that sends no session ID is credited by the name it gave at initialize', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-legacy-name-'));
  const databasePath = join(directory, 'project.sqlite');
  try {
    const host = await bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId: '42345678-1234-4234-8234-123456789012',
      principalResolver: localTokenResolver('legacy-name-secret', 'local-person'),
    });
    try {
      const client = await connectFetchMcpClient(
        `${host.url}/mcp`,
        (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('authorization', 'Bearer legacy-name-secret');
          return fetch(input, { ...init, headers });
        },
        { name: 'codex' },
      );
      try {
        const result = await client.callTool({
          name: 'exec',
          arguments: { command: 'printf "hello\\n" > legacy-unsessioned.md' },
        });
        expect(result.structuredContent).toMatchObject({ exitCode: 0 });
      } finally {
        await client.close();
      }
    } finally {
      await host.close();
    }
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        db
          .prepare(
            "SELECT DISTINCT actor_session_id, actor_session_name FROM doc_updates WHERE session LIKE 'mcp-%'",
          )
          .all()
          .map((row) => ({ ...row })),
      ).toEqual([{ actor_session_id: null, actor_session_name: 'codex' }]);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test.each([
  ['leaves the session ID out', (headers: Headers) => headers.delete('mcp-session-id')],
  [
    'sends one the brain did not issue',
    (headers: Headers) => headers.set('mcp-session-id', 'someone-elses-session'),
  ],
  [
    'sends one that cannot be decoded',
    (headers: Headers) => headers.set('mcp-session-id', 'okc1.%%%.nonce'),
  ],
])('a legacy MCP client that %s is still served, storing no name', async (_case, alter) => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-legacy-name-'));
  const databasePath = join(directory, 'project.sqlite');
  try {
    const host = await bootNodeBrain({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      databasePath,
      brainId: '52345678-1234-4234-8234-123456789012',
      principalResolver: localTokenResolver('legacy-name-secret', 'local-person'),
    });
    const statuses: number[] = [];
    try {
      const client = await connectFetchMcpClient(
        `${host.url}/mcp`,
        async (input, init) => {
          const headers = new Headers(init?.headers);
          headers.set('authorization', 'Bearer legacy-name-secret');
          alter(headers);
          const response = await fetch(input, { ...init, headers });
          statuses.push(response.status);
          return response;
        },
        { name: 'codex' },
      );
      try {
        const result = await client.callTool({
          name: 'exec',
          arguments: { command: 'printf "hello\\n" > legacy-unnamed.md' },
        });
        expect(result.structuredContent).toMatchObject({ exitCode: 0 });
      } finally {
        await client.close();
      }
    } finally {
      await host.close();
    }
    expect(statuses.filter((status) => status >= 400 && status !== 405)).toEqual([]);
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      expect(
        db
          .prepare("SELECT DISTINCT actor_session_name FROM doc_updates WHERE session LIKE 'mcp-%'")
          .all()
          .map((row) => ({ ...row })),
      ).toEqual([{ actor_session_name: null }]);
    } finally {
      db.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
