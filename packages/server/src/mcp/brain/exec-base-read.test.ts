import { DOCUMENT_VERSION_RE } from '@inkeep/openknowledge-core/schemas/api';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { memoryStore } from '../../bash/crdt-fs.test-helper.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../../storage/document-size.ts';
import { type HistoryReadRefusal, QUARANTINED_PAGE_DETAIL } from '../../storage/providers.ts';
import { registeredExec } from './exec-tool.test-helper.ts';

const REWRITE = "printf 'ONE\\ntwo\\n' > plan.md";
const EARLIER = { 'plan.md': 'e1:0' };

function planStore(refusal: HistoryReadRefusal) {
  return memoryStore({ 'plan.md': 'one\ntwo\n' }, [], {
    refusedEarlierReads: { 'plan.md': refusal },
  });
}

test('reading a quarantined page whose last indexed text is behind is refused as permanent, not as a read to retry', async () => {
  const store = memoryStore({ 'plan.md': { content: 'one\ntwo\n', mirrored: false } }, [], {
    quarantinedHeads: ['plan.md'],
  });

  const result = await registeredExec(store).handler({ command: 'cat plan.md' });

  expect(result.structuredContent).toMatchObject({
    exitCode: 1,
    error: {
      code: 'document-too-large',
      retryable: false,
      message: expect.stringContaining(QUARANTINED_PAGE_DETAIL),
    },
  });
  expect(result.structuredContent?.error?.message).not.toContain('size limit');
});

describe('exec input limits', () => {
  test.each([
    {
      field: 'cwd',
      message: /cwd.*4096/,
      limit: 4096,
      input: (size: number) => ({ cwd: '.'.padEnd(size, '/') }),
    },
    {
      field: 'base path',
      message: /path.*base.*4096/,
      limit: 4096,
      input: (size: number) => ({ base: { ['x'.repeat(size)]: 'e1.1' } }),
    },
    {
      field: 'cwd under /brain/',
      message: /cwd.*4096/,
      limit: 4096,
      input: (size: number) => ({ cwd: `/brain/${'.'.padEnd(size, '/')}` }),
    },
    {
      field: 'base path under /brain/',
      message: /path.*base.*4096/,
      limit: 4096,
      input: (size: number) => ({ base: { [`/brain/${'x'.repeat(size)}`]: 'e1.1' } }),
    },
    {
      field: 'base entry count',
      message: /base.*10000/,
      limit: 10_000,
      input: (size: number) => ({
        base: Object.fromEntries(Array.from({ length: size }, (_, i) => [`page${i}.md`, 'e1.1'])),
      }),
    },
    {
      field: 'base version',
      message: /version.*base.*256/,
      limit: 256,
      input: (size: number) => ({ base: { 'notes.md': `${'e'.repeat(size - 2)}.1` } }),
    },
  ])('accepts $field at $limit and refuses one more', async ({ input, limit, message }) => {
    const exec = registeredExec();
    const accepted = await exec.handler({ command: 'pwd', ...input(limit) });
    expect(accepted.structuredContent).toMatchObject({ exitCode: 0, stdout: '/brain\n' });

    const refused = await exec.handler({ command: 'pwd', ...input(limit + 1) });
    expect(refused).toMatchObject({
      isError: true,
      structuredContent: {
        exitCode: 1,
        stdout: '',
        wrote: [],
        error: { code: 'invalid-arguments', message: expect.stringMatching(message) },
      },
    });
  });

  test('refuses a long cwd before resolving a large set of base paths', async () => {
    const base = {
      ...Object.fromEntries(Array.from({ length: 4000 }, (_, i) => [String(i), 'e.1'])),
      '/elsewhere/page.md': 'e.1',
    };
    const result = await registeredExec().handler({
      command: 'true',
      cwd: 'a/'.repeat(32 * 1024),
      base,
    });
    expect(result.structuredContent).toMatchObject({
      cwd: '/brain',
      exitCode: 1,
      wrote: [],
      error: { code: 'invalid-arguments', message: expect.stringContaining('cwd') },
    });
    expect(result.structuredContent?.error).not.toMatchObject({
      message: expect.stringContaining('/elsewhere/page.md'),
    });
  });

  test.each([
    { name: 'ASCII', filler: 'b' },
    { name: 'astral-plane', filler: '😀' },
  ])(
    'a rewrite accepts the path and version a read reported for a page at the longest path in $name characters',
    async ({ filler }) => {
      const path = `${'a'.repeat(200)}/`
        .repeat(20)
        .concat(filler.repeat(4096 - 20 * 201 - 3), '.md');
      expect([...path]).toHaveLength(4096);
      const exec = registeredExec(memoryStore({ [path]: 'one\ntwo\n' }));

      const read = await exec.handler({ command: `cat ${path}` });
      expect(read.structuredContent).toMatchObject({
        enrichedPaths: [
          { path: `/brain/${path}`, version: expect.stringMatching(DOCUMENT_VERSION_RE) },
        ],
      });
      const [entry] = (
        read.structuredContent as { enrichedPaths: { path: string; version: string }[] }
      ).enrichedPaths;

      const rewrite = await exec.handler({
        command: `printf 'ONE\\ntwo\\n' > ${path}`,
        base: { [entry.path]: entry.version },
      });
      expect(rewrite.structuredContent).toMatchObject({
        exitCode: 0,
        wrote: [{ path: `/brain/${path}`, op: 'update' }],
      });
    },
  );

  test('a rewrite uses the base path relative to the working directory', async () => {
    const store = memoryStore({ 'notes/plan.md': 'one\ntwo\n' });
    const result = await registeredExec(store).handler({
      command: REWRITE,
      cwd: 'notes',
      base: { 'plan.md': 'e1.1' },
    });
    expect(result.structuredContent).toMatchObject({
      cwd: '/brain/notes',
      exitCode: 0,
      wrote: [{ path: '/brain/notes/plan.md', op: 'update' }],
    });
  });
});

describe('a rewrite whose base version the store cannot replay', () => {
  test.each([
    {
      refusal: { ok: false, reason: 'unavailable', cause: 'archive-unreachable' },
      error: {
        code: 'base-unavailable',
        retryable: true,
        message:
          "Reading the earlier version of /brain/plan.md that this command builds on failed because the brain's history is temporarily unavailable; retry the command. Nothing was applied.",
      },
    },
    ...(['gap', 'digest'] as const).map((cause) => ({
      refusal: { ok: false, reason: 'version-unreadable', cause },
      error: {
        code: 'base-unreadable',
        retryable: false,
        message:
          "Refused: the base version you passed for /brain/plan.md (`e1.0`) can't be read. Read /brain/plan.md again and pass the `version` from that read as its `base`. Nothing was applied.",
      },
    })),
    {
      refusal: { ok: false, reason: 'version-unreadable', cause: 'quarantined' },
      error: { code: 'document-too-large', retryable: false },
    },
  ] satisfies readonly { refusal: HistoryReadRefusal; error: unknown }[])(
    'answers $error.code when the store refuses it as $refusal.reason',
    async ({ refusal, error }) => {
      const result = await registeredExec(planStore(refusal)).handler({
        command: REWRITE,
        base: EARLIER,
      });

      expect(result.structuredContent).toMatchObject({ exitCode: 1, stdout: '', wrote: [], error });
    },
  );

  test.each([{ '../plan.md': 'e1:0' }, { 'plan.md': 'e1:99999999999999999999' }])(
    'a base entry it cannot use refuses the whole command: %o',
    async (base) => {
      const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });

      const result = await registeredExec(store).handler({ command: REWRITE, base });

      expect(result.structuredContent).toMatchObject({
        exitCode: 1,
        wrote: [],
        error: { code: 'invalid-arguments' },
      });
    },
  );

  test('the same rewrite over a base the store can replay is applied', async () => {
    const store = planStore({ ok: false, reason: 'unavailable', cause: 'archive-unreachable' });

    const result = await registeredExec(store).handler({
      command: REWRITE,
      base: { 'plan.md': 'e1:1' },
    });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/plan.md', op: 'update' }],
    });
    expect(result.structuredContent?.error).toBeUndefined();
  });
});

describe('exec replacing a page the command never read', () => {
  test('is refused as overwrite-unread and writes nothing', async () => {
    const exec = registeredExec(memoryStore({ 'plan.md': 'one\ntwo\n' }));

    const result = await exec.handler({ command: 'echo new > plan.md' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 1,
      wrote: [],
      error: { code: 'overwrite-unread' },
    });
  });

  test('is applied once the command reads the page first', async () => {
    const exec = registeredExec(memoryStore({ 'plan.md': 'one\ntwo\n' }));

    const result = await exec.handler({ command: 'cat plan.md > /dev/null && echo new > plan.md' });

    expect(result.structuredContent).toMatchObject({
      exitCode: 0,
      wrote: [{ path: '/brain/plan.md', op: 'update' }],
    });
    expect(result.structuredContent?.error).toBeUndefined();
  });
});

describe('exec page size refusals preserve the applicable limit and remedy', () => {
  test('a source-byte refusal reports the configured byte limit', async () => {
    const store = memoryStore({}, [], { maxDocBytes: 128 });
    const result = await registeredExec(store).handler({
      command: `printf '${'x'.repeat(129)}' > page.md`,
    });
    expect(result.structuredContent).toMatchObject({
      wrote: [],
      error: {
        code: 'document-too-large',
        retryable: false,
        message: expect.stringContaining('128-byte limit'),
      },
    });
  });

  test('an encoded-state refusal uses the per-page code and gives recovery independent of source size', async () => {
    const store = memoryStore({ 'page.md': 'small' }, [], { maxDocBytes: 128 });
    const metadata = new Y.Doc();
    try {
      metadata.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
      store.commit('page.md', Y.encodeStateAsUpdate(metadata));
    } finally {
      metadata.destroy();
    }
    const result = await registeredExec(store).handler({ command: 'printf changed >> page.md' });
    expect(result.structuredContent).toMatchObject({
      wrote: [],
      error: {
        code: 'document-too-large',
        retryable: false,
        message: expect.stringContaining('encoded document state'),
      },
    });
    expect(result.structuredContent?.error).toMatchObject({
      message: expect.stringContaining('Copy the current content to a new page'),
    });
  });
});

test('after session rotation a rewrite needs the earlier base and merges a later edit', async () => {
  const store = memoryStore({ 'plan.md': 'one\ntwo\n' });
  let session = 's0';
  const exec = registeredExec(
    store,
    undefined,
    undefined,
    undefined,
    {
      persistence: {
        replayStoredState: store.replayStoredState,
        commitStagedWrites: async ({ writes }) => {
          const committed = writes.map(({ documentName, update }) => {
            store.commit(documentName, update);
            return { documentName, version: { epoch: 'e1', seq: store.log(documentName).length } };
          });
          return { kind: 'committed', committed, unsettled: [] };
        },
      },
    },
    { caller: () => ({ actor: 'agent-a', onBehalfOf: 'alex', session, connectionId: session }) },
  );

  for (let i = 0; i < 40; i++) {
    session = `s${i}`;
    const read = await exec.handler({ command: 'cat plan.md' });
    expect(read.structuredContent).toMatchObject({
      exitCode: 0,
      enrichedPaths: [{ path: '/brain/plan.md', version: 'e1.1' }],
    });
  }
  session = 's0';
  store.editAfterMirror('plan.md', (text) => text.insert(text.length, 'three\n'));
  const miss = await exec.handler({ command: REWRITE });
  expect(miss.structuredContent).toMatchObject({
    exitCode: 1,
    wrote: [],
    error: { code: 'overwrite-unread', retryable: false },
  });
  expect(store.headText('plan.md')).toBe('one\ntwo\nthree\n');
  const recovered = await exec.handler({ command: REWRITE, base: { 'plan.md': 'e1.1' } });
  expect(recovered.structuredContent).toMatchObject({
    exitCode: 0,
    wrote: [{ path: '/brain/plan.md', op: 'update' }],
  });
  expect(store.headText('plan.md')).toBe('ONE\ntwo\nthree\n');
  const next = await exec.handler({ command: "printf 'ONE\\nTWO\\nthree\\n' > plan.md" });
  expect(next.structuredContent).toMatchObject({ exitCode: 0 });
  expect(store.headText('plan.md')).toBe('ONE\nTWO\nthree\n');
});
