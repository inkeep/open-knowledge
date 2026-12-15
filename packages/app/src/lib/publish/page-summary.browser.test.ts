import { MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { sharedExtensions } from '../../editor/extensions/shared.ts';
import { pageSummaryOf } from './page-summary.ts';

const DIMA_ID = 'usr_dima2026ok00';
const NAMES: ReadonlyMap<string, string> = new Map([[DIMA_ID, 'Dima']]);
const BOARD_NOTE = '<!--\nDraft for the board only. Layoffs planned for March.\n-->';

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
});

function summaryOf(frontmatter: string, body: string) {
  const source = frontmatter === '' ? body : `---\n${frontmatter}\n---\n\n${body}`;
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  const editor = new Editor({
    element: globalThis.document.createElement('div'),
    extensions: sharedExtensions,
    content: manager.parse(body),
  });
  editors.push(editor);
  return pageSummaryOf(
    { document, on() {}, off() {} },
    editor,
    'notes/roadmap.md',
    'Untitled',
    (userId) => NAMES.get(userId) ?? 'Unknown',
  );
}

describe('the link preview card summary', () => {
  test('drops comments and names members instead of showing their ids', () => {
    const summary = summaryOf(
      `title: Plan for <@${DIMA_ID}> %%draft%%`,
      `${BOARD_NOTE}\n\n# Roadmap %%internal%%\n\nVisible lead for <@${DIMA_ID}>.\n`,
    );

    expect(summary).toEqual({ title: 'Plan for Dima', description: 'Visible lead for Dima.' });
  });

  test('a heading title leaves its inline comment out', () => {
    const summary = summaryOf('', `${BOARD_NOTE}\n\n# Roadmap %%internal%%\n\nVisible lead.\n`);

    expect(summary).toEqual({ title: 'Roadmap', description: 'Visible lead.' });
  });

  test('frontmatter comments and unknown members never reach the card', () => {
    const summary = summaryOf(
      'title: Launch <!-- not before the board meets -->plan\ndescription: Owner <@usr_someone42x00> %%ask first%%',
      '# Ignored heading\n',
    );

    expect(summary).toEqual({ title: 'Launch plan', description: 'Owner Unknown' });
  });

  test('a page with no title or heading is titled by its file name without the page extension', () => {
    const summary = summaryOf('', 'Visible lead.\n');

    expect(summary).toEqual({ title: 'roadmap', description: 'Visible lead.' });
  });
});
