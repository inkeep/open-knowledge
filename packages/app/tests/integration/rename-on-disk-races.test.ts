import { existsSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { type Brain, POLL_MS, startBrain } from './outside-file-change.test-helper.ts';
import { getServerState, pollUntil } from './test-harness';

const MOVED = '# Moved page\n\nMOVED-BODY.\n';
const RECREATED = '# Recreated page\n\nRECREATED-BODY.\n';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
}, 120_000);

async function listing(brain: Brain, from: string, to: string) {
  return { from: await brain.listed(from), to: await brain.listed(to) };
}

async function awaitRenameTakenIn(brain: Brain, from: string, to: string): Promise<void> {
  await pollUntil(
    async () => {
      const seen = await listing(brain, from, to);
      return !seen.from && seen.to;
    },
    POLL_MS,
    50,
    `the listing to show ${to} in place of ${from}`,
  );
}

describe('a page renamed on disk', () => {
  test('moves to its new name when only the letter case changes', async ({ skip }) => {
    const id = crypto.randomUUID();
    const oldName = `Case-${id}.md`;
    const newName = `case-${id}.md`;
    const brain = await startBrain({ [oldName]: MOVED }, registerCleanup);
    const probe = join(brain.contentDir, 'Probe.md');
    writeFileSync(probe, '');
    const caseInsensitive = existsSync(join(brain.contentDir, 'probe.md'));
    unlinkSync(probe);
    if (!caseInsensitive) skip();
    await expect
      .poll(() => listing(brain, oldName, newName), { timeout: POLL_MS })
      .toEqual({ from: true, to: false });

    renameSync(brain.path(oldName), brain.path(newName));

    await expect
      .poll(() => listing(brain, oldName, newName), { timeout: POLL_MS, interval: 100 })
      .toEqual({ from: false, to: true });
    expect((await brain.readContent(newName)).content).toBe(MOVED);
  }, 180_000);

  test('redirects an editor that opened the page while the rename was being taken in', async () => {
    const brain = await startBrain({ 'opened.md': MOVED }, registerCleanup);
    await expect.poll(() => brain.listed('opened.md'), { timeout: POLL_MS }).toBe(true);

    renameSync(brain.path('opened.md'), brain.path('opened-renamed.md'));
    const opener = brain.connectRaw('opened.md');

    await expect
      .poll(() => opener.rejections, { timeout: POLL_MS, interval: 50 })
      .toContainEqual({ kind: 'rename-redirect', payload: 'opened-renamed.md' });
    await awaitRenameTakenIn(brain, 'opened.md', 'opened-renamed.md');
    const reader = await brain.open('opened-renamed.md');
    await pollUntil(
      () => reader.ytext.toString() === MOVED,
      POLL_MS,
      50,
      'the renamed page to open with its content',
    );
    await brain.fence();
    expect({
      oldFile: brain.disk('opened.md'),
      newFile: brain.disk('opened-renamed.md'),
      ...(await listing(brain, 'opened.md', 'opened-renamed.md')),
    }).toEqual({ oldFile: null, newFile: MOVED, from: false, to: true });
  }, 180_000);

  test('leaves its moved file alone when a page is recreated at its old name', async () => {
    const brain = await startBrain({ 'old.md': MOVED }, registerCleanup);
    const old = await brain.open('old.md');
    await pollUntil(() => old.ytext.toString() === MOVED, POLL_MS, 50, 'the page to open');

    renameSync(brain.path('old.md'), brain.path('moved.md'));
    await awaitRenameTakenIn(brain, 'old.md', 'moved.md');
    await brain.recreate('old.md');
    await brain.append('old.md', RECREATED);
    const recreated = await brain.open('old.md');
    const moved = await brain.open('moved.md');
    await pollUntil(
      () =>
        brain.disk('old.md') === RECREATED &&
        recreated.ytext.toString() === RECREATED &&
        moved.ytext.toString() === MOVED,
      POLL_MS,
      50,
      'the recreated page and the moved page to show their own content',
    );

    await brain.fence();
    expect({
      recreatedFile: brain.disk('old.md'),
      recreatedStored: (await brain.readContent('old.md')).content,
      recreatedReader: recreated.ytext.toString(),
      movedFile: brain.disk('moved.md'),
      movedStored: (await brain.readContent('moved.md')).content,
      movedReader: moved.ytext.toString(),
      ...(await listing(brain, 'old.md', 'moved.md')),
    }).toEqual({
      recreatedFile: RECREATED,
      recreatedStored: RECREATED,
      recreatedReader: RECREATED,
      movedFile: MOVED,
      movedStored: MOVED,
      movedReader: MOVED,
      from: true,
      to: true,
    });
  }, 180_000);

  test('keeps every edit at its new name when it is saved again right after the rename is taken in', async () => {
    const brain = await startBrain({ 'draft.md': MOVED }, registerCleanup);
    const editor = await brain.open('draft.md');
    await pollUntil(() => editor.ytext.toString() === MOVED, POLL_MS, 50, 'the page to open');
    editor.doc.transact(() =>
      editor.ytext.insert(editor.ytext.length, '\nFIRST-EDIT before the move.\n'),
    );
    await pollUntil(
      () => (brain.disk('draft.md') ?? '').includes('FIRST-EDIT'),
      POLL_MS,
      50,
      'the first edit to reach disk',
    );
    await brain.fence();

    renameSync(brain.path('draft.md'), brain.path('final.md'));
    editor.provider.destroy();
    await awaitRenameTakenIn(brain, 'draft.md', 'final.md');
    await brain.append('final.md', 'SAVED-AGAIN after the move.\n');
    const reopened = await brain.open('final.md');
    await pollUntil(
      () => reopened.ytext.toString().includes('SAVED-AGAIN'),
      POLL_MS,
      50,
      'the renamed page to show the second save',
    );
    reopened.doc.transact(() =>
      reopened.ytext.insert(reopened.ytext.length, '\nTYPED-AFTER the move.\n'),
    );
    await pollUntil(
      () => (brain.disk('final.md') ?? '').includes('TYPED-AFTER'),
      POLL_MS,
      50,
      'the typed edit to reach the renamed file',
    );

    await brain.fence();
    const finalFile = brain.disk('final.md');
    expect(finalFile).toMatch(/MOVED-BODY[\s\S]*FIRST-EDIT[\s\S]*SAVED-AGAIN[\s\S]*TYPED-AFTER/);
    expect({
      draftFile: brain.disk('draft.md'),
      stored: (await brain.readContent('final.md')).content,
      resident: getServerState(brain.server, 'final.md')?.ytext.toString() ?? null,
      reader: reopened.ytext.toString(),
      readerCloses: reopened.closes(),
      ...(await listing(brain, 'draft.md', 'final.md')),
    }).toEqual({
      draftFile: null,
      stored: finalFile,
      resident: finalFile,
      reader: finalFile,
      readerCloses: 0,
      from: false,
      to: true,
    });
  }, 180_000);
});
