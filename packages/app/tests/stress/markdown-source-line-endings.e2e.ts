import { randomUUID } from 'node:crypto';
import { readFile, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { EditorView } from '@codemirror/view';
import type { Page } from '@playwright/test';
import { test as base, expect } from './_helpers';

interface MarkdownFile {
  name: string;
  path: string;
  url: string;
}

const test = base.extend<{
  createFile: (source: string) => Promise<MarkdownFile>;
  peer: Page;
}>({
  createFile: async ({ api, workerServer }, use) => {
    await api.seedDocs([]);
    const name = `source-${randomUUID()}`;
    const path = join(workerServer.contentDir, `${name}.md`);
    let created = false;
    try {
      await use(async (source) => {
        await writeFile(path, source, { flag: 'wx' });
        created = true;
        return { name, path, url: `${workerServer.baseURL}/#/${name}.md` };
      });
    } finally {
      if (created) await unlink(path);
    }
  },
  peer: async ({ browser }, use) => {
    const context = await browser.newContext();
    try {
      await use(await context.newPage());
    } finally {
      await context.close();
    }
  },
});

const field = (page: Page) => page.getByRole('textbox', { name: 'Markdown source' });
const mode = (page: Page) => page.getByRole('button', { name: 'Markdown editor' });

function editorState(page: Page) {
  return field(page).evaluate((element) => {
    const content = element as Element & { cmTile?: { root: { view: EditorView } } };
    const view = content.cmTile?.root.view;
    if (!view) throw new Error('Markdown textbox has no CodeMirror view');
    const { from, to } = view.state.selection.main;
    return { text: view.state.doc.toString(), from, to, selected: view.state.sliceDoc(from, to) };
  });
}

function raw(page: Page, file: MarkdownFile) {
  return page.evaluate((name) => {
    const provider = window.__activeProvider;
    if (provider?.configuration.name !== name) throw new Error('Markdown provider changed');
    return provider.document.getText('source').toString();
  }, file.name);
}

async function openSource(page: Page, file: MarkdownFile, source: string) {
  await page.goto(file.url);
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    return provider?.configuration.name === name && provider.isSynced;
  }, file.name);
  await expect.poll(() => raw(page, file)).toBe(source);
  if ((await mode(page).getAttribute('aria-pressed')) !== 'true') await mode(page).click();
  await expect(field(page)).toBeEditable();
  await expect
    .poll(async () => (await editorState(page)).text)
    .toBe(source.replace(/\r\n?/g, '\n'));
}

async function place(page: Page, line: number, keys: string[] = []) {
  await field(page)
    .locator('.cm-line')
    .nth(line - 1)
    .click();
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Home');
  for (const key of keys) await page.keyboard.press(key);
}

async function checkEdit(writer: Page, file: MarkdownFile, expected: string, peer?: Page) {
  const actual = await raw(writer, file);
  const displayed = expected.replace(/\r\n?/g, '\n');
  await expect.poll(() => readFile(file.path)).toEqual(Buffer.from(actual));
  expect.soft(actual, 'raw Markdown on the writing replica').toBe(expected);
  expect.soft((await editorState(writer)).text, 'writer view').toBe(displayed);
  expect.soft(await readFile(file.path), 'saved file bytes').toEqual(Buffer.from(expected));
  if (peer) {
    await expect.poll(() => raw(peer, file)).toBe(actual);
    expect.soft(await raw(peer, file), 'peer source').toBe(expected);
    expect.soft((await editorState(peer)).text, 'peer view').toBe(displayed);
  }
}

for (const { label, separator, target, replacement, input } of [
  {
    label: 'printable text after CRLF',
    separator: '\r\n',
    target: 'Q',
    replacement: 'X',
    input: 'type',
  },
  {
    label: 'a NUL after CRLF',
    separator: '\r\n',
    target: '\u0000',
    replacement: '\\u0000',
    input: 'insertText',
  },
  {
    label: 'a NUL after LF',
    separator: '\n',
    target: '\u0000',
    replacement: '\\u0000',
    input: 'insertText',
  },
  {
    label: 'a NUL after lone CR',
    separator: '\r',
    target: '\u0000',
    replacement: '\\u0000',
    input: 'insertText',
  },
] as const) {
  test(`replaces ${label} and preserves the edit through undo and redo`, async ({
    page,
    createFile,
    peer,
    browser,
  }) => {
    const initial = `😀A${separator}B${target}C\n`;
    const edited = `😀A${separator}B${replacement}C\n`;
    const file = await createFile(initial);
    await openSource(page, file, initial);
    await openSource(peer, file, initial);
    await place(page, 2, ['ArrowRight', 'Shift+ArrowRight']);
    expect((await editorState(page)).selected).toBe(target);
    await (input === 'type'
      ? page.keyboard.type(replacement)
      : page.keyboard.insertText(replacement));
    await checkEdit(page, file, edited, peer);
    const fresh = await browser.newPage();
    try {
      await openSource(fresh, file, await raw(page, file));
      expect.soft((await editorState(fresh)).text, 'reopened view').toBe(`😀A\nB${replacement}C\n`);
    } finally {
      await fresh.close();
    }
    await page.keyboard.press('ControlOrMeta+z');
    await checkEdit(page, file, initial, peer);
    await page.keyboard.press('ControlOrMeta+Shift+Z');
    await checkEdit(page, file, edited, peer);
  });
}

for (const action of ['type', 'undo']) {
  test(`joins adjacent CR and LF before the next ${action}`, async ({ page, createFile }) => {
    const initial = 'p\r\na\rQ\nb\r\n';
    const file = await createFile(initial);
    await openSource(page, file, initial);
    await place(page, 3, ['Shift+ArrowRight']);
    expect((await editorState(page)).selected).toBe('Q');
    await page.keyboard.press('Backspace');
    await checkEdit(page, file, 'p\r\na\r\nb\r\n');
    if (action === 'type') {
      await page.keyboard.press('Shift+KeyX');
      await checkEdit(page, file, 'p\r\na\r\nXb\r\n');
    } else {
      await page.keyboard.press('ControlOrMeta+z');
      await checkEdit(page, file, initial);
      await page.keyboard.press('ControlOrMeta+Shift+Z');
      await checkEdit(page, file, 'p\r\na\r\nb\r\n');
    }
  });
}

test('promotes a preview when Enter completes a CRLF without adding a displayed line', async ({
  page,
  createFile,
  workerServer,
}) => {
  const file = await createFile('a\rb');
  await page.goto(`${workerServer.baseURL}/#/test-doc.md`);
  if ((await mode(page).getAttribute('aria-pressed')) !== 'true') await mode(page).click();
  await expect(field(page)).toBeVisible();
  await page.getByRole('treeitem', { name: `${file.name}.md`, exact: true }).click();
  const tab = page.locator(`[data-editor-tab-id="${file.name}"]`);
  await expect(tab).toHaveAttribute('data-preview-tab', 'true');
  await expect.poll(() => raw(page, file)).toBe('a\rb');
  await place(page, 2);
  await page.keyboard.press('Enter');
  await checkEdit(page, file, 'a\r\nb');
  await expect(tab).toBeVisible();
  await expect(tab).not.toHaveAttribute('data-preview-tab');
});

async function connection(page: Page, action: 'connect' | 'disconnect') {
  await page.evaluate(async (action) => {
    const pool = window.__providerPool;
    if (!pool) throw new Error('No active collaboration session');
    await pool.session.websocket[action]();
  }, action);
  await expect
    .poll(() => page.evaluate(() => window.__providerPool?.session.websocket.status))
    .toBe(action === 'connect' ? 'connected' : 'disconnected');
}

for (const history of ['join', 'split']) {
  for (const delivery of ['separate', 'catch-up']) {
    test(`Backspace respects the selection after a peer ${history} with ${delivery} delivery`, async ({
      createFile,
      page: sender,
      peer: receiver,
    }) => {
      const joinBreak = history === 'join';
      const initial = joinBreak ? 'a\rQ\nb' : 'a\rQ\nbc';
      const file = await createFile(initial);
      await openSource(sender, file, initial);
      if (!joinBreak) {
        await place(sender, 2, ['Shift+ArrowRight']);
        expect((await editorState(sender)).selected).toBe('Q');
        await sender.keyboard.press('Backspace');
        await expect.poll(() => readFile(file.path, 'utf8')).toBe('a\r\nbc');
      }
      const baseline = joinBreak ? initial : 'a\r\nbc';
      await openSource(receiver, file, baseline);
      await place(
        receiver,
        2,
        joinBreak ? ['ArrowRight', 'Shift+ArrowRight'] : ['Shift+ArrowRight'],
      );
      expect((await editorState(receiver)).selected).toBe(joinBreak ? '\n' : 'b');

      const deliveries = await receiver.evaluateHandle((name) => {
        const provider = window.__activeProvider;
        if (provider?.configuration.name !== name) throw new Error('Receiver provider changed');
        const states: string[] = [];
        const text = provider.document.getText('source');
        text.observe((event) => {
          if (!event.transaction.local) states.push(text.toString());
        });
        return states;
      }, file.name);
      if (delivery === 'catch-up') await connection(receiver, 'disconnect');
      if (joinBreak) {
        await place(sender, 2, ['Shift+ArrowRight']);
        expect((await editorState(sender)).selected).toBe('Q');
        await sender.keyboard.press('Backspace');
      } else {
        await field(sender).focus();
        await sender.keyboard.press('ControlOrMeta+z');
      }
      const first = joinBreak ? 'a\r\nb' : initial;
      await expect.poll(() => readFile(file.path, 'utf8')).toBe(first);
      if (delivery === 'separate') await expect.poll(() => raw(receiver, file)).toBe(first);

      await field(sender).locator('.cm-line').last().click();
      await expect(field(sender)).toBeFocused();
      await sender.keyboard.press('Home');
      if (!joinBreak) {
        await sender.keyboard.press('Shift+ArrowRight');
        expect((await editorState(sender)).selected).toBe('b');
      }
      await sender.keyboard.press('Shift+KeyX');
      const beforeBackspace = joinBreak ? 'a\r\nXb' : 'a\rQ\nXc';
      await expect.poll(() => readFile(file.path, 'utf8')).toBe(beforeBackspace);
      if (delivery === 'catch-up') {
        expect(await raw(receiver, file)).toBe(baseline);
        await connection(receiver, 'connect');
      }
      await expect.poll(() => raw(receiver, file)).toBe(beforeBackspace);
      expect(await deliveries.jsonValue()).toEqual(
        delivery === 'separate' ? [first, beforeBackspace] : [beforeBackspace],
      );
      await field(receiver).focus();
      await expect(field(receiver)).toBeFocused();
      expect
        .soft(await editorState(receiver), 'selection before Backspace')
        .toEqual(
          joinBreak
            ? { text: 'a\nXb', from: 2, to: 2, selected: '' }
            : { text: 'a\nQ\nXc', from: 4, to: 5, selected: 'X' },
        );
      const afterBackspace = joinBreak ? 'aXb' : 'a\rQ\nc';
      await receiver.keyboard.press('Backspace');
      await checkEdit(receiver, file, afterBackspace, sender);
      await receiver.keyboard.press('ControlOrMeta+z');
      await checkEdit(receiver, file, beforeBackspace, sender);
      await receiver.keyboard.press('ControlOrMeta+Shift+Z');
      await checkEdit(receiver, file, afterBackspace, sender);
    });
  }
}

test('types over the restored selection after undoing a Markdown edit after CRLF', async ({
  createFile,
  page,
}) => {
  const initial = 'start\r\nBQC\r\n';
  const file = await createFile(initial);
  await openSource(page, file, initial);
  await place(page, 2, ['ArrowRight', 'Shift+ArrowRight']);
  expect((await editorState(page)).selected).toBe('Q');
  await page.keyboard.press('Shift+KeyX');
  const firstEdit = await raw(page, file);
  expect(firstEdit).not.toBe(initial);
  await expect.poll(() => readFile(file.path, 'utf8')).toBe(firstEdit);
  await page.keyboard.press('ControlOrMeta+z');
  await expect.poll(() => readFile(file.path, 'utf8')).toBe(initial);
  expect.soft((await editorState(page)).selected, 'selection restored by Undo').toBe('Q');
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Shift+KeyY');
  await checkEdit(page, file, 'start\r\nBYC\r\n');
});

test('inserts LF at both selected occurrences in a Markdown file with Windows line endings', async ({
  createFile,
  page,
}) => {
  const initial = '\uFEFFstart\r\nAQB\r\nCQD\r\n';
  const file = await createFile(initial);
  await openSource(page, file, initial);
  await place(page, 2, ['ArrowRight', 'Shift+ArrowRight']);
  expect((await editorState(page)).selected).toBe('Q');
  await page.keyboard.press('ControlOrMeta+d');
  const targets = await field(page).evaluate((element) => {
    const content = element as Element & { cmTile?: { root: { view: EditorView } } };
    const view = content.cmTile?.root.view;
    if (!view) throw new Error('Markdown textbox has no CodeMirror view');
    return view.state.selection.ranges.map(({ from, to }) => view.state.sliceDoc(from, to));
  });
  expect(targets).toEqual(['Q', 'Q']);
  await expect(field(page)).toBeFocused();
  await page.keyboard.press('Enter');
  await checkEdit(page, file, '\uFEFFstart\r\nA\nB\r\nC\nD\r\n');
});

test('Backspace keeps peer text inserted before a selected Markdown line break', async ({
  createFile,
  page: receiver,
  peer: sender,
}) => {
  const file = await createFile('a\nb');
  await openSource(receiver, file, 'a\nb');
  await openSource(sender, file, 'a\nb');
  await place(receiver, 1, ['End', 'Shift+ArrowRight']);
  expect((await editorState(receiver)).selected).toBe('\n');
  await place(sender, 1, ['End']);
  await sender.keyboard.press('Shift+KeyX');
  await expect.poll(() => raw(receiver, file)).toBe('aX\nb');
  await field(receiver).focus();
  await expect(field(receiver)).toBeFocused();
  expect
    .soft((await editorState(receiver)).selected, 'selected break after peer insertion')
    .toBe('\n');
  await receiver.keyboard.press('Backspace');
  await checkEdit(receiver, file, 'aXb', sender);
});
