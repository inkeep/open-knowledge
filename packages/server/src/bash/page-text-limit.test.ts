import { Buffer } from 'node:buffer';
import { describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { createDocExtensions } from '../doc-extensions.ts';
import { registeredExec } from '../mcp/brain/exec-tool.test-helper.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../storage/document-size.ts';
import { stagedUpdate } from './commit-staged.ts';
import { memoryStore } from './crdt-fs.test-helper.ts';
import { CrdtFileSystem } from './crdt-fs.ts';

const docExtensions = createDocExtensions();

const LIMIT = 1024;

describe('exec page text size', () => {
  test('a source refusal gives the agent its measured limit and a preserving remedy', async () => {
    const store = memoryStore({}, [], { maxDocBytes: 16 });
    const result = await registeredExec(store).handler({
      command: "printf 'abcdefghijklmnopq' > page.md",
    });
    const text = result.content
      .filter((item) => item.type === 'text')
      .map((item) => item.text)
      .join('\n');
    expect(text).toContain('17 UTF-8 bytes');
    expect(text).toContain('16-byte limit');
    expect(text).toContain('Split the content into linked pages');
    expect(text).toContain('Nothing was applied.');
  });

  test.each(['a'.repeat(LIMIT), 'é'.repeat(LIMIT / 2)])(
    'a new page can use the whole UTF-8 text budget',
    async (text) => {
      const store = memoryStore({}, [], { maxDocBytes: LIMIT });
      const fs = new CrdtFileSystem(store);

      await fs.writeFile('/page.md', text);

      expect(await fs.readFile('/page.md')).toBe(text);
      expect(fs.stagedChanges().wrote).toEqual([{ path: 'page.md', op: 'create', bytes: LIMIT }]);
    },
  );

  test.each(['a'.repeat(LIMIT + 1), `${'é'.repeat(LIMIT / 2)}a`])(
    'a create over the UTF-8 text budget is refused without creating a page',
    async (text) => {
      const store = memoryStore({}, [], { maxDocBytes: LIMIT });
      const fs = new CrdtFileSystem(store);

      await expect(fs.writeFile('/page.md', text)).rejects.toMatchObject({ code: 'EFBIG' });

      expect(await fs.exists('/page.md')).toBe(false);
      expect(fs.stagedChanges().wrote).toEqual([]);
      expect(store.refusals.entries()).toEqual([
        {
          code: 'document-too-large',
          op: 'open',
          path: 'page.md',
          retryable: false,
          detail: `document source text is ${LIMIT + 1} UTF-8 bytes, over the ${LIMIT}-byte limit. Split the content into linked pages without losing text, or reduce it with the user's approval.`,
        },
      ]);
    },
  );

  test('the shell stages exact-budget text from a history-heavy page', async () => {
    const store = memoryStore({ 'page.md': 'previous text' }, [], { maxDocBytes: LIMIT });
    const fs = new CrdtFileSystem(store);
    for (let index = 0; index < 80; index++) {
      store.editAfterMirror('page', (text) => {
        text.insert(0, 'x');
        text.delete(0, 1);
      });
    }
    const history = new Y.Doc();
    for (const update of store.log('page')) Y.applyUpdate(history, update);
    expect(Y.encodeStateAsUpdate(history).byteLength).toBeGreaterThan(LIMIT);
    history.destroy();
    const text = 'x'.repeat(LIMIT);

    await fs.writeFile('/page.md', text);
    await fs.writeFile('/page.md', 'y'.repeat(LIMIT));

    expect(await fs.readFile('/page.md')).toBe('y'.repeat(LIMIT));
    expect(fs.stagedChanges().wrote).toEqual([{ path: 'page.md', op: 'update', bytes: LIMIT }]);
  });

  test('an append accepts the exact byte limit and preserves that text after refusing another byte', async () => {
    const initial = 'é'.repeat(LIMIT / 2 - 1);
    const store = memoryStore({ 'page.md': initial }, [], { maxDocBytes: LIMIT });
    const fs = new CrdtFileSystem(store);

    await fs.appendFile('/page.md', 'é');
    await expect(fs.appendFile('/page.md', 'x')).rejects.toMatchObject({ code: 'EFBIG' });

    expect(await fs.readFile('/page.md')).toBe(`${initial}é`);
    expect(Buffer.byteLength(await fs.readFile('/page.md'), 'utf8')).toBe(LIMIT);
    expect(fs.stagedChanges().wrote).toEqual([{ path: 'page.md', op: 'update', bytes: LIMIT }]);
  });
  test('encoded state remains bounded when the page text fits', async () => {
    const store = memoryStore({ 'page.md': 'small' }, [], { maxDocBytes: LIMIT });
    const payload = new Y.Doc();
    payload.getMap('metadata').set('payload', 'x'.repeat(MAX_DOCUMENT_STATE_BYTES));
    store.commit('page', Y.encodeStateAsUpdate(payload));
    payload.destroy();
    const fs = new CrdtFileSystem(store);

    await fs.writeFile('/page.md', 'changed');
    const staged = fs.stagedChanges().documents[0];
    if (!staged) throw new Error('expected the shell to stage text');
    const outcome = await stagedUpdate(docExtensions, store.replayStoredState, staged, LIMIT);

    expect(outcome).toMatchObject({
      refusal: {
        code: 'document-too-large',
        op: 'commit',
        path: 'page.md',
        retryable: false,
        detail: expect.stringContaining('encoded document state'),
      },
    });
    expect(store.refusals.entries()).toEqual([]);
  });
});
