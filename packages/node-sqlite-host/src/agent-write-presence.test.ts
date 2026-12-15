import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { Principal } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, expect, test } from 'vitest';
import * as Y from 'yjs';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

interface PresenceEntry {
  readonly displayName: string;
  readonly currentDoc?: string;
  readonly mode: string;
  readonly ts: number;
}

const person: Principal = {
  id: 'principal-agent-write-presence',
  displayName: 'Sam Rivera',
  displayEmail: 'sam@example.test',
  display_name: 'Sam Rivera',
  display_email: 'sam@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const brainId = '42345678-1234-4234-8234-123456789012';

let directory = '';
let host: NodeBrain;
let systemDoc: Y.Doc;
let system: HocuspocusProvider;

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), 'node-agent-write-presence-'));
  host = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'project.sqlite'),
    brainId,
    localPrincipal: person,
  });
  systemDoc = new Y.Doc();
  system = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    name: SYSTEM_DOC_NAME,
    document: systemDoc,
  });
  await new Promise<void>((resolve) => system.on('synced', () => resolve()));
}, 30_000);

afterAll(async () => {
  system?.destroy();
  systemDoc?.destroy();
  await host?.close();
  await rm(directory, { recursive: true, force: true });
});

function presenceOn(docName: string): PresenceEntry | undefined {
  for (const state of system.awareness?.getStates().values() ?? []) {
    const entries = Object.values((state.agentPresence ?? {}) as Record<string, PresenceEntry>);
    const entry = entries.find((candidate) => candidate.currentDoc === docName);
    if (entry) return entry;
  }
  return undefined;
}

test('a /v1 write by a named agent shows that agent on the page it wrote, settled to idle', async () => {
  const docName = `presence-${crypto.randomUUID().slice(0, 8)}`;
  const since = Date.now();
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/${brainId}`,
    `${docName}.md`,
    { content: '# Written\n', mode: 'replace' },
    {
      headers: {
        origin: host.url,
        [SESSION_ID_HEADER]: 'presence-writer',
        [SESSION_NAME_HEADER]: 'Claude T1',
      },
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);

  await expect
    .poll(() => presenceOn(docName), { timeout: 5_000 })
    .toMatchObject({ displayName: 'Claude T1', currentDoc: docName, mode: 'idle' });
  expect(presenceOn(docName)?.ts).toBeGreaterThanOrEqual(since);
});
