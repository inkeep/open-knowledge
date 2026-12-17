import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ForwardLinksSuccessSchema } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  type Brain,
  POLL_MS,
  startBrain,
  type WatchedClient,
} from './outside-file-change.test-helper.ts';
import { fetchForwardLinks, getServerState, pollUntil } from './test-harness';

const ORIGINAL = '# Original page\n\nOLD-PAGE-BODY.\n';
const OLD_EDIT = 'OLD-EDITOR-EDIT made before the delete.';
const RECREATED = '# Recreated page\n\nNew body with [target](target.md).\n';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
}, 120_000);

function carriesOldText(text: string | null): boolean {
  return text !== null && (text.includes('OLD-PAGE-BODY') || text.includes('OLD-EDITOR-EDIT'));
}

async function holdOldPageWithSavedEdit(
  brain: Brain,
  documentPath: string,
): Promise<WatchedClient> {
  const editor = await brain.open(documentPath);
  await pollUntil(() => editor.ytext.toString() === ORIGINAL, POLL_MS, 50, 'the old page to open');
  editor.doc.transact(() => editor.ytext.insert(editor.ytext.length, `\n${OLD_EDIT}\n`));
  await pollUntil(
    () => (brain.disk(documentPath) ?? '').includes('OLD-EDITOR-EDIT'),
    POLL_MS,
    50,
    'the old editor edit to reach disk',
  );
  return editor;
}

async function pageState(brain: Brain, documentPath: string, reader: WatchedClient) {
  const read = await brain.readContent(documentPath);
  return {
    disk: brain.disk(documentPath),
    stored: read.content,
    resident: getServerState(brain.server, documentPath)?.ytext.toString() ?? null,
    reader: reader.ytext.toString(),
    readerCloses: reader.closes(),
    listed: await brain.listed(documentPath),
  };
}

describe('a page recreated in the app at a path whose file was just deleted', () => {
  test('ends with the latest text on disk while an editor still holds the old page, and the old text never returns', async () => {
    const brain = await startBrain({ 'page.md': ORIGINAL }, registerCleanup);
    const stale = await holdOldPageWithSavedEdit(brain, 'page.md');

    unlinkSync(brain.path('page.md'));
    await brain.recreate('page.md');
    stale.doc.transact(() =>
      stale.ytext.insert(stale.ytext.length, '\nA late line from the editor on the old page.\n'),
    );
    await brain.append('page.md', 'LATEST-FIRST written after the recreation.\n');
    await brain.append('page.md', 'LATEST-SECOND written after the recreation.\n');
    const reader = await brain.open('page.md');
    await pollUntil(
      () =>
        (brain.disk('page.md') ?? '').includes('LATEST-SECOND') &&
        reader.ytext.toString() === brain.disk('page.md'),
      POLL_MS,
      50,
      'the latest text to reach disk and a fresh reader',
    );

    await brain.fence();
    const state = await pageState(brain, 'page.md', reader);
    expect(state.disk).toMatch(/LATEST-FIRST[\s\S]*LATEST-SECOND/);
    expect({
      oldTextOnDisk: carriesOldText(state.disk),
      oldTextStored: carriesOldText(state.stored),
      oldTextResident: carriesOldText(state.resident),
      oldTextInReader: carriesOldText(state.reader),
      storedMatchesDisk: state.stored === state.disk,
      residentMatchesDisk: state.resident === state.disk,
      readerMatchesDisk: state.reader === state.disk,
      listed: state.listed,
    }).toEqual({
      oldTextOnDisk: false,
      oldTextStored: false,
      oldTextResident: false,
      oldTextInReader: false,
      storedMatchesDisk: true,
      residentMatchesDisk: true,
      readerMatchesDisk: true,
      listed: true,
    });
  }, 180_000);

  test('survives with its new content when it is created as soon as the deleted page leaves the listing', async () => {
    const brain = await startBrain({ 'page.md': ORIGINAL }, registerCleanup);
    const old = await brain.open('page.md');
    await pollUntil(() => old.ytext.toString() === ORIGINAL, POLL_MS, 50, 'the old page to open');

    unlinkSync(brain.path('page.md'));
    await pollUntil(
      async () => !(await brain.listed('page.md')),
      POLL_MS,
      10,
      'the deleted page to leave the listing',
    );
    await brain.recreate('page.md');
    const fresh = await brain.open('page.md');
    await pollUntil(
      () => fresh.ytext.toString() === '',
      POLL_MS,
      50,
      'the recreated page to open with its own empty content',
    );

    await brain.fence();
    expect(await pageState(brain, 'page.md', fresh)).toEqual({
      disk: '',
      stored: '',
      resident: '',
      reader: '',
      readerCloses: 0,
      listed: true,
    });
  }, 180_000);

  test.each(['on disk', 'in the app'] as const)(
    'keeps its written content, links and listing when the path was deleted %s',
    async (where) => {
      const brain = await startBrain(
        { 'page.md': ORIGINAL, 'target.md': '# Target\n' },
        registerCleanup,
      );
      const old = await brain.open('page.md');
      await pollUntil(() => old.ytext.toString() === ORIGINAL, POLL_MS, 50, 'the old page to open');

      if (where === 'on disk') unlinkSync(brain.path('page.md'));
      else await brain.deleteInApp('page.md');
      await brain.recreate('page.md');
      await brain.append('page.md', RECREATED);
      const reader = await brain.open('page.md');
      await pollUntil(
        () => brain.disk('page.md') === RECREATED && reader.ytext.toString() === RECREATED,
        POLL_MS,
        50,
        'the written content to reach disk and a fresh reader',
      );

      await brain.fence();
      const links = async () => {
        const response = await fetchForwardLinks(brain.server.baseUrl, 'page.md');
        expect(response.status).toBe(200);
        return ForwardLinksSuccessSchema.parse(await response.json()).items.flatMap((link) =>
          link.kind === 'document' || link.kind === 'missing_document'
            ? [`${link.kind === 'document' ? 'resolved' : 'missing'}:${link.target}`]
            : [],
        );
      };
      await expect.poll(links, { timeout: POLL_MS, interval: 100 }).toEqual(['resolved:target.md']);
      expect(await pageState(brain, 'page.md', reader)).toEqual({
        disk: RECREATED,
        stored: RECREATED,
        resident: RECREATED,
        reader: RECREATED,
        readerCloses: 0,
        listed: true,
      });
    },
    180_000,
  );
});

describe('a page deleted on disk', () => {
  test.each([
    'a file the ignore rules exclude',
    'a link to a file outside the project',
    'a link to itself',
  ] as const)(
    'does not come back when %s appears at its name',
    async (arrival) => {
      const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ok-outside-target-')));
      registerCleanup(() => rmSync(outside, { recursive: true, force: true }));
      writeFileSync(join(outside, 'elsewhere.md'), '# Elsewhere\n');
      const name = 'excluded-page.md';
      const brain = await startBrain({ [name]: ORIGINAL }, registerCleanup);
      await expect.poll(() => brain.listed(name), { timeout: POLL_MS }).toBe(true);

      unlinkSync(brain.path(name));
      await pollUntil(
        async () => !(await brain.listed(name)),
        POLL_MS,
        50,
        'the deleted page to leave the listing',
      );

      if (arrival === 'a file the ignore rules exclude') {
        writeFileSync(join(brain.contentDir, '.gitignore'), 'excluded-*.md\n');
        await pollUntil(
          async () => {
            const probe = `excluded-probe-${crypto.randomUUID()}.md`;
            writeFileSync(brain.path(probe), '# Probe\n');
            await brain.fence();
            return !(await brain.listed(probe));
          },
          POLL_MS,
          0,
          'the ignore rule to take effect',
        );
        writeFileSync(brain.path(name), '# Back as an excluded file\n');
      } else if (arrival === 'a link to a file outside the project') {
        symlinkSync(join(outside, 'elsewhere.md'), brain.path(name));
      } else {
        symlinkSync(brain.path(name), brain.path(name));
      }

      await brain.fence();
      const read = await brain.readContent(name);
      expect({
        listed: await brain.listed(name),
        served: read.status === 200,
        content: read.content,
      }).toEqual({ listed: false, served: false, content: null });
    },
    180_000,
  );
});
