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
    const oldName = `Case-${id}`;
    const newName = `case-${id}`;
    const brain = await startBrain({ [`${oldName}.md`]: MOVED }, registerCleanup);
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
    await expect.poll(() => brain.listed('opened'), { timeout: POLL_MS }).toBe(true);

    renameSync(brain.path('opened'), brain.path('opened-renamed'));
    const opener = brain.connectRaw('opened');

    await expect
      .poll(() => opener.rejections, { timeout: POLL_MS, interval: 50 })
      .toContainEqual({ kind: 'rename-redirect', payload: 'opened-renamed' });
    await awaitRenameTakenIn(brain, 'opened', 'opened-renamed');
    const reader = await brain.open('opened-renamed');
    await pollUntil(
      () => reader.ytext.toString() === MOVED,
      POLL_MS,
      50,
      'the renamed page to open with its content',
    );
    await brain.fence();
    expect({
      oldFile: brain.disk('opened'),
      newFile: brain.disk('opened-renamed'),
      ...(await listing(brain, 'opened', 'opened-renamed')),
    }).toEqual({ oldFile: null, newFile: MOVED, from: false, to: true });
  }, 180_000);

  test('leaves its moved file alone when a page is recreated at its old name', async () => {
    const brain = await startBrain({ 'old.md': MOVED }, registerCleanup);
    const old = await brain.open('old');
    await pollUntil(() => old.ytext.toString() === MOVED, POLL_MS, 50, 'the page to open');

    renameSync(brain.path('old'), brain.path('moved'));
    await awaitRenameTakenIn(brain, 'old', 'moved');
    await brain.recreate('old');
    await brain.append('old', RECREATED);
    const recreated = await brain.open('old');
    const moved = await brain.open('moved');
    await pollUntil(
      () =>
        brain.disk('old') === RECREATED &&
        recreated.ytext.toString() === RECREATED &&
        moved.ytext.toString() === MOVED,
      POLL_MS,
      50,
      'the recreated page and the moved page to show their own content',
    );

    await brain.fence();
    expect({
      recreatedFile: brain.disk('old'),
      recreatedStored: (await brain.readContent('old')).content,
      recreatedReader: recreated.ytext.toString(),
      movedFile: brain.disk('moved'),
      movedStored: (await brain.readContent('moved')).content,
      movedReader: moved.ytext.toString(),
      ...(await listing(brain, 'old', 'moved')),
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
    const editor = await brain.open('draft');
    await pollUntil(() => editor.ytext.toString() === MOVED, POLL_MS, 50, 'the page to open');
    editor.doc.transact(() =>
      editor.ytext.insert(editor.ytext.length, '\nFIRST-EDIT before the move.\n'),
    );
    await pollUntil(
      () => (brain.disk('draft') ?? '').includes('FIRST-EDIT'),
      POLL_MS,
      50,
      'the first edit to reach disk',
    );
    await brain.fence();

    renameSync(brain.path('draft'), brain.path('final'));
    editor.provider.destroy();
    await awaitRenameTakenIn(brain, 'draft', 'final');
    await brain.append('final', 'SAVED-AGAIN after the move.\n');
    const reopened = await brain.open('final');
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
      () => (brain.disk('final') ?? '').includes('TYPED-AFTER'),
      POLL_MS,
      50,
      'the typed edit to reach the renamed file',
    );

    await brain.fence();
    const finalFile = brain.disk('final');
    expect(finalFile).toMatch(/MOVED-BODY[\s\S]*FIRST-EDIT[\s\S]*SAVED-AGAIN[\s\S]*TYPED-AFTER/);
    expect({
      draftFile: brain.disk('draft'),
      stored: (await brain.readContent('final')).content,
      resident: getServerState(brain.server, 'final')?.ytext.toString() ?? null,
      reader: reopened.ytext.toString(),
      readerCloses: reopened.closes(),
      ...(await listing(brain, 'draft', 'final')),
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
