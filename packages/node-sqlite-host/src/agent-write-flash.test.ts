import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { ACTIVITY_TTL_MS, type AgentFlashEntry } from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const person: Principal = {
  id: 'principal-agent-write-flash',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '52345678-1234-4234-8234-123456789012';

let directory = '';
let host: NodeBrain;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'node-agent-write-flash-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: person,
  });
}, 30_000);

afterAll(async () => {
  await host?.close();
  await rm(directory, { recursive: true, force: true });
});

async function write(
  docName: string,
  content: string,
  position: 'replace' | 'append',
  headers: Record<string, string>,
) {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/${brainId}`,
    `${docName}.md`,
    { content, mode: position },
    { headers: { origin: host.url, ...headers } },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { sessionId } = (await response.json()) as { sessionId: string };
  return { session: sessionId };
}

async function documentIdAt(docName: string): Promise<string> {
  const response = await fetch(
    `${host.url}/v1/brains/${brainId}/documents/lookup?${new URLSearchParams({ path: `${docName}.md` })}`,
    { headers: { 'openknowledge-connection-type': 'cli', origin: host.url } },
  );
  expect(response.status, await response.clone().text()).toBe(200);
  const { id } = (await response.json()) as { id: string };
  return id;
}

async function open(docName: string) {
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name: docName,
    document,
  });
  await new Promise<void>((resolve) => provider.on('synced', () => resolve()));
  return {
    document,
    flash: () => Object.fromEntries(document.getMap<AgentFlashEntry>('agent-flash').entries()),
    close: () => {
      provider.destroy();
      document.destroy();
    },
  };
}

const named = { [SESSION_ID_HEADER]: 'flash-writer', [SESSION_NAME_HEADER]: 'ClaudeT1' };

function flashKey(
  flash: Readonly<Record<string, AgentFlashEntry>>,
  describedAs: string,
): string | undefined {
  return Object.entries(flash).find(([, entry]) => entry.description?.startsWith(describedAs))?.[0];
}
const displayNamed = {
  [SESSION_ID_HEADER]: 'flash-writer',
  [SESSION_NAME_HEADER]: 'Claude T1',
};

test('a /v1 write by a named agent reaches an open reader as one update carrying its content and flash', async () => {
  const docName = `flash-${crypto.randomUUID().slice(0, 8)}`;
  await write(docName, '# Seed\n', 'replace', {});
  const reader = await open(docName);
  try {
    expect(reader.flash()).toEqual({});
    const timestamp = Date.now() - ACTIVITY_TTL_MS - 1;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(timestamp);
    onTestFinished(() => clock.mockRestore());
    const previous = await write(docName, '# Earlier edit\n', 'replace', {
      ...named,
      [SESSION_ID_HEADER]: 'earlier-writer',
    });
    clock.mockRestore();
    expect(previous.session).toMatch(/^api-caller-[\w-]{43}$/);
    const flashedAt = () =>
      Object.entries(reader.flash()).find(([, entry]) => entry.timestamp === timestamp)?.[0];
    await expect.poll(flashedAt).toBeDefined();
    const previousKey = flashedAt() ?? '';

    const flashTransactions: { fragment: boolean; source: boolean }[] = [];
    const flash = reader.document.getMap('agent-flash');
    const fragment = reader.document.getXmlFragment('default');
    const source = reader.document.getText('source');
    reader.document.on('afterTransaction', (transaction: Y.Transaction) => {
      const changed = new Set<unknown>(transaction.changed.keys());
      if (!changed.has(flash)) return;
      flashTransactions.push({ fragment: changed.has(fragment), source: changed.has(source) });
    });

    const written = await write(docName, 'Added by the agent.\n', 'append', named);
    expect(written.session).toMatch(/^api-caller-[\w-]{43}$/);
    await expect
      .poll(() => flashKey(reader.flash(), 'Added (ClaudeT1)'), { timeout: 5_000 })
      .toBeDefined();
    const agentId = flashKey(reader.flash(), 'Added (ClaudeT1)') ?? '';
    expect(agentId).not.toBe(previousKey);

    expect(reader.flash()[agentId]).toMatchObject({
      agentId,
      type: 'insert',
      description: 'Added (ClaudeT1): Added by the agent.',
      changedBlocks: { from: 1, to: 2 },
    });
    expect(reader.flash()[previousKey]).toBeUndefined();
    expect(flashTransactions).toEqual([{ fragment: true, source: true }]);
  } finally {
    reader.close();
  }
});

test('a /v1 write from no named agent leaves an open reader with no flash', async () => {
  const docName = `flash-${crypto.randomUUID().slice(0, 8)}`;
  await write(docName, '# Seed\n', 'replace', {});
  const reader = await open(docName);
  try {
    await write(docName, 'Added anonymously.\n', 'append', {});
    await expect
      .poll(() => reader.document.getText('source').toString(), { timeout: 5_000 })
      .toContain('Added anonymously.');
    expect(reader.flash()).toEqual({});
  } finally {
    reader.close();
  }
});

test.each([
  ['an agent id', 'ClaudeT1'],
  ['a display name', 'Claude T1'],
])(
  'a /v1 write named with %s whose connection id is invalid is refused and leaves an open reader with no flash',
  async (_, agentName) => {
    const docName = `flash-${crypto.randomUUID().slice(0, 8)}`;
    await write(docName, '# Seed\n', 'replace', {});
    const reader = await open(docName);
    try {
      const id = await documentIdAt(docName);
      const malformed = {
        [SESSION_ID_HEADER]: 'w'.repeat(65),
        [SESSION_NAME_HEADER]: agentName,
      };
      for (const content of ['First malformed write.\n', 'Second malformed write.\n']) {
        const refused = await fetch(
          `${host.url}/v1/brains/${brainId}/documents/${encodeURIComponent(id)}/content/write`,
          {
            method: 'POST',
            headers: {
              'openknowledge-connection-type': 'cli',
              'content-type': 'application/json',
              origin: host.url,
              ...malformed,
            },
            body: JSON.stringify({ content, mode: 'append' }),
          },
        );
        expect(refused.status, await refused.clone().text()).toBe(400);
        expect(await refused.text()).toContain(`${SESSION_ID_HEADER} is invalid`);
      }
      await expect
        .poll(() => reader.document.getText('source').toString(), { timeout: 5_000 })
        .toBe('# Seed\n');
      expect(reader.flash()).toEqual({});
    } finally {
      reader.close();
    }
  },
);

test('two /v1 edits from one connection under a display name leave one flash entry, keyed to the signed-in person', async () => {
  const docName = `flash-${crypto.randomUUID().slice(0, 8)}`;
  await write(docName, '# Seed\n', 'replace', {});
  const reader = await open(docName);
  try {
    await write(docName, 'First named write.\n', 'append', displayNamed);
    await write(docName, 'Second named write.\n', 'append', displayNamed);
    await expect
      .poll(() => reader.document.getText('source').toString(), { timeout: 5_000 })
      .toContain('Second named write.');
    await expect
      .poll(() => Object.keys(reader.flash()), { timeout: 5_000 })
      .toEqual([expect.stringMatching(/^agent-writer-/)]);
  } finally {
    reader.close();
  }
});
