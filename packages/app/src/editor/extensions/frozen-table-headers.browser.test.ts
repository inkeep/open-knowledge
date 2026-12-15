import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { assert, expect, test, vi } from 'vitest';
import { FrozenTableHeaders } from './frozen-table-headers';
import { sharedExtensions } from './shared';

test('typing without a table skips header layout until a table appears', async ({
  onTestFinished,
}) => {
  const pane = document.createElement('div');
  pane.dataset.testid = 'editor-scroll-container';
  document.body.append(pane);
  const editor = new Editor({
    element: pane.appendChild(document.createElement('div')),
    extensions: [...sharedExtensions, FrozenTableHeaders],
    content: '<p>Plain text</p>',
  });
  onTestFinished(() => {
    editor.destroy();
    pane.remove();
  });
  await new Promise(requestAnimationFrame);
  const measure = vi.spyOn(pane, 'getBoundingClientRect');
  editor.view.dispatch(editor.state.tr.insertText('x'));
  expect(editor.state.doc.textContent).toBe('xPlain text');
  expect(measure).not.toHaveBeenCalled();

  const markdown = new MarkdownManager({ extensions: coreExtensions });
  const table = editor.schema.nodeFromJSON(markdown.parse('| A |\n| --- |\n| B |')).firstChild;
  assert(table);
  editor.view.dispatch(editor.state.tr.insert(editor.state.doc.content.size, table));
  expect(pane.querySelector('th')?.textContent).toBe('A');
  expect(measure).toHaveBeenCalled();
});

test('pins the header when Find selects a match inside a previously skipped table', async ({
  onTestFinished,
}) => {
  const pane = document.createElement('div');
  pane.dataset.testid = 'editor-scroll-container';
  pane.className = 'tiptap-editor';
  pane.style.cssText = 'height: 240px; overflow: auto';
  const host = pane.appendChild(document.createElement('div'));
  document.body.append(pane);
  onTestFinished(() => pane.remove());

  const intro = Array.from({ length: 100 }, (_, i) => `Section ${i + 1}`).join('\n\n');
  const rows = Array.from({ length: 50 }, (_, i) => `| ${i === 25 ? 'Needle' : i + 1} |`);
  const markdown = `${intro}\n\n| Item |\n| --- |\n${rows.join('\n')}`;
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, FrozenTableHeaders],
    content: new MarkdownManager({ extensions: coreExtensions }).parse(markdown),
  });
  onTestFinished(() => editor.destroy());
  const table = host.querySelector('table');
  const header = table?.querySelector('th');
  const block = table?.closest('.ok-chunk-wrapper');
  assert(table && header && block);

  let skipped = false;
  block.addEventListener('contentvisibilityautostatechange', (event) => {
    if (event instanceof ContentVisibilityAutoStateChangeEvent) skipped = event.skipped;
  });
  await expect.poll(() => skipped).toBe(true);

  editor.commands.setFindQuery('Needle');
  expect(editor.commands.selectNextFindMatch()).toBe(true);
  const match = table.querySelector('.ok-find-match-active');
  assert(match);
  match.scrollIntoView({ block: 'center', behavior: 'instant' });

  const viewport = pane.getBoundingClientRect();
  const target = match.getBoundingClientRect();
  expect(target.top).toBeGreaterThanOrEqual(viewport.top);
  expect(target.bottom).toBeLessThanOrEqual(viewport.bottom);
  expect(table.getBoundingClientRect().top).toBeLessThan(viewport.top);
  expect(table.getBoundingClientRect().bottom).toBeGreaterThan(viewport.bottom);
  await expect
    .poll(() => Math.abs(header.getBoundingClientRect().top - viewport.top))
    .toBeLessThan(2);
});
