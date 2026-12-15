import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { openNodeSqliteDb } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bootNodeBrain } from './boot.ts';
import { localTokenResolver } from './token-resolver.ts';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'exec-move-advisories-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

interface ExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly wrote: readonly unknown[];
  readonly advisories: readonly { readonly path: string; readonly brokenLinks: unknown[] }[];
  readonly warnings?: readonly { readonly code: string; readonly detail: string }[];
}

const MIRRORED_PAGES =
  'SELECT COUNT(*) AS pages FROM doc_md_heads m JOIN docs d ON d.doc_id = m.doc_id WHERE d.deleted_at IS NULL';

async function mirroredPages(databasePath: string): Promise<number> {
  const db = openNodeSqliteDb(databasePath, { fileMustExist: true });
  try {
    const [row] = (await db.query<{ pages: number }>(MIRRORED_PAGES)).rows;
    return Number(row?.pages ?? 0);
  } finally {
    db.close();
  }
}

async function withBrain(
  run: (
    exec: (command: string) => Promise<ExecResult>,
    mirrored: (pages: number) => Promise<void>,
  ) => Promise<void>,
) {
  const databasePath = join(directory, 'project.sqlite');
  const host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath,
    brainId: '12345678-1234-4234-8234-123456789012',
    principalResolver: localTokenResolver('mcp-secret', 'local-person'),
  });
  try {
    const client = await connectFetchMcpClient(`${host.url}/mcp`, async (input, init) => {
      const headers = new Headers(init?.headers);
      if (!headers.has('openknowledge-connection-type'))
        headers.set('openknowledge-connection-type', 'cli');
      headers.set('authorization', 'Bearer mcp-secret');
      return fetch(input, {
        ...init,
        headers,
      });
    });
    try {
      await run(
        async (command) => {
          const result = await client.callTool({ name: 'exec', arguments: { command } });
          expect(result.isError, command).toBeUndefined();
          return result.structuredContent as unknown as ExecResult;
        },
        (pages) =>
          vi.waitFor(async () => expect(await mirroredPages(databasePath)).toBe(pages), {
            timeout: 20_000,
            interval: 100,
          }),
      );
    } finally {
      await client.close();
    }
  } finally {
    await host.close();
  }
}

test('an exec mv relinks the pages that linked the moved page, lists them in wrote and reports no broken link', async () => {
  await withBrain(async (exec, mirrored) => {
    const seeded = await exec(
      "mkdir -p xa xb && printf '# Note\\n\\nSee [other](other.md).\\n' > xa/note.md && " +
        "printf '# Other\\n\\nBack to [note](note.md).\\n' > xa/other.md",
    );
    expect(seeded.exitCode).toBe(0);
    await mirrored(2);

    const moved = await exec('mv xa/note.md xb/note.md');

    expect(moved.wrote).toEqual([
      { path: '/brain/xb/note.md', op: 'rename', from: '/brain/xa/note.md' },
      { path: '/brain/xa/other.md', op: 'update' },
    ]);
    expect(moved.advisories).toEqual([]);
    await vi.waitFor(
      async () =>
        expect((await exec('cat xa/other.md xb/note.md')).stdout).toBe(
          '# Other\n\nBack to [note](../xb/note.md).\n# Note\n\nSee [other](../xa/other.md).\n',
        ),
      { timeout: 20_000, interval: 200 },
    );
  });
}, 60_000);

test('a move of many pages relinks their referrers without a search-limit notice', async () => {
  await withBrain(async (exec, mirrored) => {
    const names = [...Array.from({ length: 11 }, (_, index) => `p${index + 1}`), 'zz note'];
    expect(
      (
        await exec(
          `mkdir -p arc && for i in $(seq 1 11); do printf '# P%s\\n' "$i" > "p$i.md"; done && printf '# Mine\\n' > 'zz note.md' && printf '[mine](./zz%%20note.md) and [one](p1.md)\\n' > index.md`,
        )
      ).exitCode,
    ).toBe(0);
    await mirrored(13);

    const moved = await exec(`mv ${names.map((name) => `'${name}.md'`).join(' ')} arc/`);

    expect(moved.warnings?.map((warning) => warning.code) ?? []).not.toContain(
      'exec_advisories_omitted',
    );
    expect(moved.wrote).toContainEqual({ path: '/brain/index.md', op: 'update' });
    expect(moved.advisories).toEqual([]);
    await vi.waitFor(
      async () =>
        expect((await exec('cat index.md')).stdout).toBe(
          '[mine](./arc/zz%20note.md) and [one](arc/p1.md)\n',
        ),
      { timeout: 20_000, interval: 200 },
    );
  });
}, 60_000);
