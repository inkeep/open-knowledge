import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Page } from '@playwright/test';
import { expect, readSourceCaretHead, test, toggleMode } from './_helpers';

const pasteStart = 'M8-chunked-HTML';
const pasteEnd = 'ENDPASTE';
const pasteBody = `${'lorem ipsum dolor sit amet '.repeat(19_050)}${pasteEnd}`;
const html = `<p>${pasteStart}</p><p>${pasteBody}</p>`;
const markdown = `${pasteStart}\n\n${pasteBody}\n`;

function readSource(page: Page, documentPath: string) {
  return page.evaluate((name) => {
    const provider = window.__activeProvider;
    if (provider?.configuration.name !== name) throw new Error(`Expected provider for ${name}`);
    return provider.document.getText('source').toString();
  }, documentPath);
}

async function readSavedMarkdown(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function openDocument(page: Page, url: string, documentPath: string, initial: string) {
  await page.goto(url);
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    return provider?.configuration.name === name && provider.isSynced;
  }, documentPath);
  await expect.poll(() => readSource(page, documentPath)).toBe(initial);
}

for (const { title, documentPath, prefix, selected = '', suffix, line, key } of [
  {
    title: 'pastes converted HTML as one block before the existing suffix',
    documentPath: 'clipboard-placement-lf.md',
    prefix: 'M4-hotel\n\n```html h=300px preview\n<span>M5-embed</span>\n```',
    suffix: '\n\nM6-charlie\n',
    line: /^`{3}$/,
    key: 'End',
  },
  {
    title: 'pastes converted HTML after the entire CRLF before the existing suffix',
    documentPath: 'clipboard-placement-crlf.md',
    prefix: 'a\r\n',
    suffix: 'b',
    line: /^b$/,
    key: 'Home',
  },
  {
    title: 'replaces selected text between a carriage return and a line feed with one paste',
    documentPath: 'clipboard-placement-selected.md',
    prefix: 'p\r\na\r',
    selected: 'Q',
    suffix: '\nb\r\n',
    line: /^Q$/,
    key: 'Home',
  },
]) {
  test(title, async ({ api, browser, page, workerServer }, testInfo) => {
    const initial = prefix + selected + suffix;
    const expected = prefix + markdown + suffix;
    const path = join(workerServer.contentDir, documentPath);
    const url = `${workerServer.baseURL}/#/${documentPath}`;
    await api.seedDocs([{ name: documentPath, markdown: initial }]);
    await expect.poll(() => readFile(path, 'utf8')).toBe(initial);

    const peer = await browser.newPage();
    try {
      await openDocument(peer, url, documentPath, initial);
      await openDocument(page, url, documentPath, initial);
      await toggleMode(page, 'source');

      const source = page.getByRole('textbox', { name: 'Markdown source' });
      await source.locator('.cm-line').filter({ hasText: line }).click();
      await expect(source).toBeFocused();
      await page.keyboard.press(key);
      expect(await readSourceCaretHead(page)).toBe(prefix.replaceAll('\r\n', '\n').length);
      if (selected) {
        await page.keyboard.press('Shift+End');
        expect(
          await source.evaluate((field) => field.ownerDocument.getSelection()?.toString()),
        ).toBe(selected);
      }

      await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin: workerServer.baseURL,
      });
      await page.evaluate(
        (payload) =>
          navigator.clipboard.write([
            new ClipboardItem({
              'text/html': new Blob([payload], { type: 'text/html' }),
              'text/plain': new Blob(['rich fixture'], { type: 'text/plain' }),
            }),
          ]),
        html,
      );
      await source.evaluate((field, tail) => {
        field.addEventListener(
          'paste',
          (event) => {
            if (
              event instanceof ClipboardEvent &&
              event.isTrusted &&
              event.clipboardData?.getData('text/html').includes(tail)
            ) {
              field.setAttribute('data-observed-paste', tail);
            }
          },
          { capture: true, once: true },
        );
      }, pasteEnd);
      await expect(source).toBeFocused();
      await page.keyboard.press('ControlOrMeta+v');
      await expect(source).toHaveAttribute('data-observed-paste', pasteEnd);

      await expect.poll(() => readSource(page, documentPath)).toContain(`${pasteEnd}\n`);
      const actual = await readSource(page, documentPath);
      await expect
        .poll(() => readSource(peer, documentPath), { message: 'quiet peer source' })
        .toBe(actual);
      await expect
        .poll(() => readSavedMarkdown(path), { message: 'saved Markdown bytes' })
        .toBe(actual);
      await testInfo.attach('settled-source.md', { body: actual, contentType: 'text/markdown' });

      expect(actual, 'complete paste at the original caret').toBe(expected);
    } finally {
      await peer.close();
    }
  });
}
