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
