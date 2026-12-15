import { describe, expect, test } from 'vitest';
import { clientValidator } from '../strict-client.test-helper.ts';
import { registeredExec } from './exec-tool.test-helper.ts';
import type { BrainExecDeps } from './shared/commit.ts';

const BRAIN_URL = 'https://cloud.example/acme/handbook';

function cloudExec(deps: Pick<BrainExecDeps, 'brainUrl' | 'abortSignal'> = {}) {
  return registeredExec(undefined, undefined, undefined, undefined, undefined, {
    brainUrl: async () => BRAIN_URL,
    ...deps,
  });
}

function heldLookup() {
  const called = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<string | undefined>();
  const brainUrl = () => {
    called.resolve();
    return answer.promise;
  };
  return { called: called.promise, answer, brainUrl };
}

describe('exec gives each written page its signed-in browser address', () => {
  test('pages and text documents carry the address the app opens them at', async () => {
    const exec = cloudExec();

    const result = await exec.handler({
      command:
        'mkdir -p "Q3 plans" settings && echo a > "Q3 plans/Launch brief.md" && echo b > deck.mdx && echo c > settings/notes.md && echo d > tool.py',
    });

    expect(result.structuredContent?.wrote).toEqual(
      expect.arrayContaining([
        {
          path: '/brain/Q3 plans/Launch brief.md',
          op: 'create',
          bytes: 2,
          url: `${BRAIN_URL}/~/Q3%20plans/Launch%20brief.md`,
        },
        { path: '/brain/deck.mdx', op: 'create', bytes: 2, url: `${BRAIN_URL}/~/deck.mdx` },
        {
          path: '/brain/settings/notes.md',
          op: 'create',
          bytes: 2,
          url: `${BRAIN_URL}/~/-/settings/notes.md`,
        },
        { path: '/brain/tool.py', op: 'create', bytes: 2, url: `${BRAIN_URL}/~/tool.py` },
      ]),
    );
    const validation = clientValidator(exec.outputSchema)(result.structuredContent);
    expect(validation.valid, validation.errorMessage).toBe(true);
  });

  test.each([
    ['notes/plan.md', `${BRAIN_URL}/~/notes/plan.md`],
    ['notes/plan.mdx', `${BRAIN_URL}/~/notes/plan.mdx`],
  ])('a page written at %s is addressed by that file path', async (path, url) => {
    const result = await cloudExec().handler({ command: `mkdir -p notes && echo a > ${path}` });

    expect(result.structuredContent?.wrote).toEqual(
      expect.arrayContaining([{ path: `/brain/${path}`, op: 'create', bytes: 2, url }]),
    );
  });

  test('a moved page carries its new address', async () => {
    const result = await cloudExec().handler({ command: 'mv notes.md "Read me.md"' });

    expect(result.structuredContent?.wrote).toEqual([
      expect.objectContaining({
        path: '/brain/Read me.md',
        op: 'rename',
        url: `${BRAIN_URL}/~/Read%20me.md`,
      }),
    ]);
  });

  test('an edited page carries its address', async () => {
    const result = await cloudExec().handler({ command: 'echo more >> notes.md' });

    expect(result.structuredContent?.wrote).toEqual([
      expect.objectContaining({
        path: '/brain/notes.md',
        op: 'update',
        url: `${BRAIN_URL}/~/notes.md`,
      }),
    ]);
  });

  test('a moved folder carries no address', async () => {
    const result = await cloudExec().handler({ command: 'mv img media' });

    expect(result.structuredContent?.wrote).toEqual([
      { path: '/brain/media', op: 'rename', from: '/brain/img' },
    ]);
  });

  test('uploaded files, folders and deletions carry no address', async () => {
    const result = await cloudExec().handler({
      command: 'mkdir brand && mv img/logo.png brand/ && rm notes.md',
    });

    const wrote = result.structuredContent?.wrote as readonly Record<string, unknown>[];
    expect(wrote).toHaveLength(3);
    for (const entry of wrote) expect(entry).not.toHaveProperty('url');
  });

  test('a folder replaced by a page at its path leaves the address on the page only', async () => {
    const result = await cloudExec().handler({ command: 'rm -r img && echo a > img' });

    expect(result.structuredContent?.wrote).toEqual([
      { path: '/brain/img/logo.png', op: 'delete', kind: 'asset' },
      { path: '/brain/img', op: 'delete' },
      { path: '/brain/img', op: 'create', bytes: 2, url: `${BRAIN_URL}/~/img` },
    ]);
  });

  test.each([
    ['a brain on this computer', undefined],
    ['a Cloud brain with no name', async () => undefined],
    ['a Cloud brain whose address lookup fails', () => Promise.reject(new Error('lookup failed'))],
  ])('%s gives no address', async (_case, brainUrl) => {
    const exec = registeredExec(undefined, undefined, undefined, undefined, undefined, {
      brainUrl,
    });

    const result = await exec.handler({ command: 'echo a > page.md' });

    expect(result.structuredContent?.wrote).toEqual([
      { path: '/brain/page.md', op: 'create', bytes: 2 },
    ]);
  });

  test('an address lookup that never answers still lets the receipt return', async () => {
    const result = await cloudExec({ brainUrl: () => new Promise(() => {}) }).handler({
      command: 'echo a > page.md',
    });

    expect(result.structuredContent?.wrote).toEqual([
      { path: '/brain/page.md', op: 'create', bytes: 2 },
    ]);
  });

  test('a request cancelled during the address lookup returns the receipt without waiting for it', async () => {
    const lookup = heldLookup();
    const cancel = new AbortController();
    const pending = cloudExec({ brainUrl: lookup.brainUrl, abortSignal: cancel.signal }).handler({
      command: 'echo a > page.md',
    });

    await lookup.called;
    cancel.abort();
    lookup.answer.resolve(BRAIN_URL);
    const result = await pending;

    expect(result.structuredContent?.wrote).toEqual([
      { path: '/brain/page.md', op: 'create', bytes: 2 },
    ]);
  });
});
