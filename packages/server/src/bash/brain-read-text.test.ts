import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { expect, test } from 'vitest';
import {
  type BrainReadServiceOptions,
  type BrainReadStore,
  createBrainReadService,
} from '../brain-reads/index.ts';
import { createBrainReadRouterClient } from '../brain-reads/rpc.ts';
import { recalledTexts, withBrainReadTexts } from './brain-read-text.ts';
import { runBrainCommand } from './brain-shell.ts';
import { ConnectionViews } from './connection-views.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';

function fixture(
  contents: Record<string, string>,
  mirrored = false,
  options: Partial<BrainReadServiceOptions> = {},
  batchOptions: { readonly maxBatchDocuments?: number } = {},
  onEvent?: (event: { kind: string; documentId?: string }) => Promise<void> | undefined,
) {
  const store = memoryStore(
    Object.fromEntries(
      Object.entries(contents).map(([name, content]) => [name, { content, mirrored }]),
    ),
  );
  const entries = store.registry.catalogSnapshot();
  let calls = 0;
  const backend: BrainReadStore = {
    async catalog() {
      return {
        revision: 'one',
        entries: entries.map((entry) => ({
          kind: 'document' as const,
          documentId: entry.id,
          path: entry.path,
        })),
      };
    },
    async read(request) {
      const entry = entries.find((entry) => entry.id === request.documentId);
      if (!entry) return { status: 'not-found' };
      const row = await (request.source === 'mirror'
        ? store.corpus.readMirroredHead(entry.path)
        : store.ledger.readStoredHead(entry.path));
      if (!row.ok)
        return { status: request.source === 'mirror' ? 'mirror-unavailable' : 'not-found' };
      if (row.version === undefined) throw new Error('fixture head has no version');
      return { status: 'ok', text: row.content, version: row.version };
    },
    async metadata() {
      throw new Error('metadata must not be needed to reuse a prepared read');
    },
    async candidates({ revision, documentIds }) {
      return { revision, documentIds };
    },
  };
  const scope = createBrainReadService(backend, { ...options, authorize: async () => {} });
  const client = createBrainReadRouterClient(scope.service);
  const controller = new AbortController();
  const bridge = withBrainReadTexts(
    store,
    {
      ...client,
      streamDocumentTexts(input, options) {
        calls++;
        if (!onEvent) return client.streamDocumentTexts(input, options);
        const hook = onEvent;
        type Events = Awaited<ReturnType<typeof client.streamDocumentTexts>>;
        return client.streamDocumentTexts(input, options).then(
          (events) =>
            (async function* () {
              for await (const event of events) {
                await hook(event);
                yield event;
              }
            })() as unknown as Events,
        );
      },
      readDocumentTexts(input, options) {
        calls++;
        return client.readDocumentTexts(input, options);
      },
    },
    controller.signal,
    batchOptions,
  );
  return { store, bridge, scope, controller, calls: () => calls };
}

test('eight concurrent requested reads share one batch and preserve operand results', async () => {
  const contents = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`p${i}.md`, `café ${i}\n`]),
  );
  const f = fixture(contents);
  try {
    const rows = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        f.bridge.corpus.readMirroredHead(storedDocumentPath(`p${i}.md`)),
      ),
    );
    expect(rows).toEqual(
      Array.from({ length: 8 }, (_, i) => ({
        ok: true,
        content: `café ${i}\n`,
        version: { epoch: 'e1', seq: 1 },
      })),
    );
    expect(f.calls()).toBe(1);
    expect(f.store.counts.headReads).toBe(8);
  } finally {
    f.scope.close();
  }
});

test('large reader operands fit their acquisition budget without speculative reconstruction', async () => {
  const contents = { 'a.md': 'x'.repeat(64 * 1024), 'b.md': 'y'.repeat(64 * 1024) };
  const f = fixture(contents, false, { maxReadBytes: 192 * 1024, maxDocumentBytes: 128 * 1024 });
  try {
    const command = 'head -c 1 a.md b.md';
    const expected = await runBrainCommand({ store: memoryStore(contents), command });
    const result = await runBrainCommand({ store: f.bridge, command });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe(expected.stdout);
    expect(result.stdout).toContain('x');
    expect(result.stdout).toContain('y');
    expect(result.reads).toHaveLength(2);
    expect(f.store.counts.headReads).toBe(2);
  } finally {
    f.scope.close();
  }
});

test.each([40, 400])(
  'grep admits %i cold file operands without changing output or recorded versions',
  async (count) => {
    const paths = Array.from({ length: count }, (_, i) => `p${String(i).padStart(2, '0')}.md`);
    const f = fixture(Object.fromEntries(paths.map((path) => [path, 'agent café\n'])));
    const catalogReadsBefore = f.store.calls.catalogSnapshot;
    try {
      const result = await runBrainCommand({
        store: f.bridge,
        command: `grep -l agent ${paths.join(' ')}`,
      });
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(`${paths.join('\n')}\n`);
      expect(result.reads).toHaveLength(count);
      expect(result.reads?.map((row) => row.version)).toEqual(
        paths.map(() => ({ epoch: 'e1', seq: 1 })),
      );
      expect(f.store.counts.headReads).toBe(count);
      expect(f.store.calls.catalogSnapshot - catalogReadsBefore).toBeLessThanOrEqual(2);
    } finally {
      f.scope.close();
    }
  },
);

test('a single large head operand is acquired once without a speculative batch', async () => {
  const f = fixture({ 'big.md': 'agent'.repeat(16 * 1024) });
  try {
    const result = await runBrainCommand({ store: f.bridge, command: 'head -c 5 big.md' });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('agent');
    expect(f.store.counts.headReads).toBe(1);
    expect(f.calls()).toBe(1);
  } finally {
    f.scope.close();
  }
});

test('cancellation discards queued reads before acquisition', async () => {
  const f = fixture({ 'a.md': 'one\n' });
  try {
    const pending = f.bridge.corpus.readMirroredHead(storedDocumentPath('a.md'));
    f.controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.calls()).toBe(0);
    expect(f.store.counts.headReads).toBe(0);
  } finally {
    f.scope.close();
  }
});

test('coalescing preserves recent writes, expected versions, and fresh subsequent commands', async () => {
  const f = fixture({ 'a.md': 'old\n', 'b.md': 'old\n' }, true);
  try {
    f.store.editAfterMirror('a.md', (text) => text.insert(text.length, 'needle a\n'));
    f.store.editAfterMirror('b.md', (text) => text.insert(text.length, 'needle b\n'));
    f.store.recordWrite('conn', 'a.md');
    const input = {
      store: f.bridge,
      command: 'grep -F needle a.md b.md',
      connection: { id: 'conn', views: new ConnectionViews() },
      expectedHeads: new Map([[storedDocumentPath('b.md'), { epoch: 'e1', seq: 2 }]]),
    };
    const first = await runBrainCommand(input);
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toBe('a.md:needle a\nb.md:needle b\n');
    expect(first.reads?.map((row) => row.version)).toEqual([
      { epoch: 'e1', seq: 2 },
      { epoch: 'e1', seq: 2 },
    ]);
    f.store.editAfterMirror('a.md', (text) => text.insert(text.length, 'needle newer\n'));
    const second = await runBrainCommand(input);
    expect(second.stdout).toContain('a.md:needle newer\n');
    expect(second.reads?.find((row) => row.documentPath === 'a.md')?.version).toEqual({
      epoch: 'e1',
      seq: 3,
    });
  } finally {
    f.scope.close();
  }
});

test('coalesced text still charges logical read budgets and gives staged content precedence', async () => {
  const f = fixture({ 'a.md': 'old\n', 'b.md': 'needle\n' });
  try {
    const staged = await runBrainCommand({
      store: f.bridge,
      command: "printf 'needle staged\\n' > a.md; grep -F needle a.md b.md",
    });
    expect(staged.exitCode).toBe(0);
    expect(staged.stdout).toBe('a.md:needle staged\nb.md:needle\n');
    const limited = await runBrainCommand({
      store: f.bridge,
      command: 'grep -l needle a.md b.md',
      readBudget: { files: 1, bytes: 1024 },
    });
    expect(limited.refusal?.code).toBe('exec-budget-exceeded');
  } finally {
    f.scope.close();
  }
});

test('fifty concurrent document reads use two requests with contract-sized batching', async () => {
  const contents = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [`batch-${i}.md`, `document ${i}\n`]),
  );
  const f = fixture(contents, false, {}, { maxBatchDocuments: 32 });
  try {
    const rows = await Promise.all(
      Object.entries(contents).map(async ([name, content]) => {
        const entry = f.store.registry.catalogSnapshot().find((row) => row.path === name);
        if (!entry) throw new Error('Fixture document is missing');
        const read = await f.bridge.ledger.readStoredHead(entry.path);
        expect(read.ok && read.content).toBe(content);
        return read;
      }),
    );
    expect(rows).toHaveLength(50);
    expect(f.calls()).toBe(2);
  } finally {
    f.scope.close();
  }
});

test('fifty concurrent document reads fit one byte-bounded streaming request', async () => {
  const contents = Object.fromEntries(
    Array.from({ length: 50 }, (_, i) => [`batch-${i}.md`, `document ${i}\n`]),
  );
  const f = fixture(contents, false, {}, { maxBatchDocuments: 64 });
  try {
    const rows = await Promise.all(
      Object.entries(contents).map(async ([name, content]) => {
        const entry = f.store.registry.catalogSnapshot().find((row) => row.path === name);
        if (!entry) throw new Error('Fixture document is missing');
        const read = await f.bridge.ledger.readStoredHead(entry.path);
        expect(read.ok && read.content).toBe(content);
        return read;
      }),
    );
    expect(rows).toHaveLength(50);
    expect(f.calls()).toBe(1);
  } finally {
    f.scope.close();
  }
});

test('a stream hands over each document before later documents finish', async () => {
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  let largeStarted = false;
  const f = fixture(
    { 'small.md': 'small\n', 'large.md': 'x'.repeat(2560 * 1024) },
    true,
    {},
    {},
    (event) => {
      if (event.kind !== 'begin' || largeStarted) return undefined;
      const small = f.store.registry.catalogSnapshot().find((entry) => entry.path === 'small.md');
      if (event.documentId === small?.id) return undefined;
      largeStarted = true;
      return held;
    },
  );
  try {
    const small = f.bridge.corpus.readMirroredHead(storedDocumentPath('small.md'));
    const large = f.bridge.corpus.readMirroredHead(storedDocumentPath('large.md'));
    let largeDone = false;
    void large.then(() => {
      largeDone = true;
    });
    expect(await small).toMatchObject({ ok: true, content: 'small\n' });
    expect(largeDone).toBe(false);
    release();
    expect(await large).toMatchObject({ ok: true, content: 'x'.repeat(2560 * 1024) });
  } finally {
    release();
    f.scope.close();
  }
});

test('the recall budget counts a page of wide characters at two bytes each', () => {
  const recalled = recalledTexts(10);
  const version = { epoch: 'e1', seq: 1 };
  recalled.remember(storedDocumentPath('wide.md'), { content: '日本語日本語', version });
  recalled.remember(storedDocumentPath('narrow.md'), { content: 'abcdef', version });
  expect(recalled.recall(storedDocumentPath('wide.md'), version)).toBeUndefined();
  expect(recalled.recall(storedDocumentPath('narrow.md'), version)?.content).toBe('abcdef');
});
