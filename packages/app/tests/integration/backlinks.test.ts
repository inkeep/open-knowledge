import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import {
  agentWriteMdRequest,
  awaitBacklinkIndexed,
  createTestClient,
  createTestServer,
  fetchBacklinks,
  pollUntil,
} from './test-harness';

test('backlink endpoints update after persisted agent writes', async () => {
  const server = await createTestServer();

  try {
    const alpha = await agentWriteMdRequest(server.port, {
      documentPath: 'alpha.md',
      markdown: '# Alpha\n\nLinks to [[beta]].\n',
      position: 'replace',
    });
    if (!alpha.ok) throw new Error(`alpha write failed: ${alpha.status}`);

    const beta = await agentWriteMdRequest(server.port, {
      documentPath: 'beta.md',
      markdown: '# Beta\n\nBody.\n',
      position: 'replace',
    });
    if (!beta.ok) throw new Error(`beta write failed: ${beta.status}`);

    await expect(
      pollUntil(async () => {
        const res = await fetchBacklinks(server.port, 'beta.md');
        const data = (await res.json()) as {
          items?: Array<{ path: string; anchor: string | null }>;
        };
        return (
          Array.isArray(data.items) &&
          data.items.some((entry) => entry.path === 'alpha.md' && entry.anchor === null)
        );
      }),
    ).resolves.toBeUndefined();
  } finally {
    await server.cleanup();
  }
});

test('backlink endpoints update from live client edits once they persist', async () => {
  const server = await createTestServer({ debounce: 1500, maxDebounce: 2000 });
  const client = await createTestClient(server.port, 'alpha.md');

  try {
    writeFileSync(join(server.contentDir, 'beta.md'), '# Beta\n\nBody.\n', 'utf-8');
    client.ytext.insert(0, '# Alpha\n\nLinks to [[beta]].\n');

    await expect(
      pollUntil(
        async () => {
          const res = await fetchBacklinks(server.port, 'beta.md');
          const data = (await res.json()) as {
            items?: Array<{ path: string; anchor: string | null }>;
          };
          return (
            Array.isArray(data.items) &&
            data.items.some((entry) => entry.path === 'alpha.md' && entry.anchor === null)
          );
        },
        15_000,
        50,
      ),
    ).resolves.toBeUndefined();
  } finally {
    await client.cleanup();
    await server.cleanup();
  }
});

const DISK_EDIT_BACKLINK_TIMEOUT_MS = 45_000;
test(
  'backlink endpoints update after external disk edits',
  async () => {
    const server = await createTestServer();

    try {
      writeFileSync(join(server.contentDir, 'beta.md'), '# Beta\n\nBody.\n', 'utf-8');
      writeFileSync(
        join(server.contentDir, 'gamma.md'),
        '# Gamma\n\nReferences [[beta]].\n',
        'utf-8',
      );

      await expect(awaitBacklinkIndexed(server, 'beta.md', 'gamma.md')).resolves.toBeUndefined();
    } finally {
      await server.cleanup();
    }
  },
  DISK_EDIT_BACKLINK_TIMEOUT_MS,
);
