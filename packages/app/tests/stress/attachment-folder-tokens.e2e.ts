import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OPENKNOWLEDGE_BRAIN_MARKER, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import type { Page } from '@playwright/test';
import {
  createPngBuffer,
  escapeRegExp,
  expect,
  test,
  uniqueAssetName,
  uploadStored,
  waitForActiveProviderSynced,
  waitForImageDecoded,
} from './_helpers';

const EDITOR = '.ProseMirror:not(.composer-prosemirror)';

function writeBrainConfig(contentDir: string, body: string): void {
  mkdirSync(join(contentDir, OPENKNOWLEDGE_DIR), { recursive: true });
  writeFileSync(join(contentDir, OPENKNOWLEDGE_BRAIN_MARKER), body);
}

function readBrainConfig(contentDir: string): string {
  const path = join(contentDir, OPENKNOWLEDGE_BRAIN_MARKER);
  return existsSync(path) ? readFileSync(path, 'utf-8') : '';
}

async function openDoc(page: Page, documentPath: string): Promise<void> {
  await page.goto(`/#/${documentPath}.md`);
  await page.waitForSelector(EDITOR);
  await waitForActiveProviderSynced(page);
}

async function dropPngIntoEditor(page: Page, bytes: Buffer, filename: string): Promise<void> {
  await page.evaluate(
    ({ b, name }) => {
      const editor = document.querySelector<HTMLElement>('.ProseMirror:not(.composer-prosemirror)');
      if (!editor) throw new Error('no editor');
      const dt = new DataTransfer();
      dt.items.add(new File([new Uint8Array(b)], name, { type: 'image/png' }));
      const rect = editor.getBoundingClientRect();
      const init = {
        dataTransfer: dt,
        bubbles: true,
        cancelable: true,
        clientX: rect.left + Math.floor(rect.width / 2),
        clientY: rect.top + Math.floor(rect.height / 2),
      };
      editor.dispatchEvent(new DragEvent('dragover', init));
      editor.dispatchEvent(new DragEvent('drop', init));
    },
    { b: Array.from(bytes), name: filename },
  );
}

async function sourceText(page: Page): Promise<string> {
  return page.evaluate(
    () => window.__activeProvider?.document?.getText('source')?.toString() ?? '',
  );
}

test.describe('Attachment folder path variables', () => {
  let configBefore: string | undefined;

  test.beforeEach(({ workerServer }) => {
    configBefore = existsSync(join(workerServer.contentDir, OPENKNOWLEDGE_BRAIN_MARKER))
      ? readBrainConfig(workerServer.contentDir)
      : undefined;
  });

  test.afterEach(({ workerServer }) => {
    if (configBefore === undefined) {
      rmSync(join(workerServer.contentDir, OPENKNOWLEDGE_BRAIN_MARKER), { force: true });
    } else {
      writeBrainConfig(workerServer.contentDir, configBefore);
    }
  });

  test('with no setting, a dropped image lands in a folder named after its document and renders', async ({
    page,
    api,
    workerServer,
  }) => {
    const runId = randomUUID().slice(0, 8);
    const folder = `tokens-${runId}`;
    const documentPath = `${folder}/meeting`;
    const assetName = uniqueAssetName('photo.png', runId);
    await api.seedDocs([{ name: documentPath, markdown: 'Notes\n' }]);
    writeBrainConfig(workerServer.contentDir, '');

    await openDoc(page, documentPath);
    await page.click(EDITOR);
    const stored = uploadStored(page);
    await dropPngIntoEditor(page, createPngBuffer(runId), assetName);

    await expect
      .poll(() => sourceText(page), { timeout: 10_000 })
      .toMatch(new RegExp(escapeRegExp(`meeting.assets/${assetName}`)));
    await stored;
    expect(existsSync(join(workerServer.contentDir, folder, 'meeting.assets', assetName))).toBe(
      true,
    );
    await waitForImageDecoded(page.locator(`${EDITOR} img`).first());
  });
});
