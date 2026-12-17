import { describe, expect, test } from 'vitest';
import {
  commentContentFromClipboardHtml,
  commentContentFromPlainText,
} from './comment-clipboard-paste';

const USER_ID = 'usr_mu72zqskkdfx';
const MEMBERS = new Map([[USER_ID, 'Shelby Woods']]);
const DOC_HTML = `<p>An LLM generates <strong>likely</strong> text. <span data-user-id="${USER_ID}" data-user-mention="">Shelby Woods</span></p>\n<p>It can be wrong.</p>`;

const person = (text: string) => ({
  type: 'text',
  text,
  marks: [{ type: 'commentPerson', attrs: { userId: USER_ID } }],
});

describe('commentContentFromClipboardHtml', () => {
  test('a mention of a project member becomes a comment mention with the member name', () => {
    expect(commentContentFromClipboardHtml(DOC_HTML, MEMBERS)).toEqual([
      { type: 'text', text: 'An LLM generates ' },
      { type: 'text', text: 'likely' },
      { type: 'text', text: ' text. ' },
      person('Shelby Woods'),
      { type: 'hardBreak' },
      { type: 'text', text: 'It can be wrong.' },
    ]);
  });

  test('a mention copied from another comment is recognized too', () => {
    const html = `<p>ping <span data-comment-person="${USER_ID}">Shelby</span></p>`;

    expect(commentContentFromClipboardHtml(html, MEMBERS)).toEqual([
      { type: 'text', text: 'ping ' },
      person('Shelby Woods'),
    ]);
  });

  test('someone who is not a member of this project pastes as their name only', () => {
    expect(commentContentFromClipboardHtml(DOC_HTML, new Map())).toContainEqual({
      type: 'text',
      text: 'Shelby Woods',
    });
  });

  test('a private thread pastes mentions as plain names', () => {
    const content = commentContentFromClipboardHtml(DOC_HTML, null) ?? [];

    expect(content).toContainEqual({ type: 'text', text: 'Shelby Woods' });
    expect(JSON.stringify(content)).not.toContain('commentPerson');
  });

  test('a span from another app that only carries data-user-id is not treated as a mention', () => {
    const slack = '<p>ask <span data-user-id="U05ABCDEFGH">@bob</span></p>';

    expect(commentContentFromClipboardHtml(slack, new Map([['U05ABCDEFGH', 'Bob']]))).toBeNull();
  });

  test('an unmarked mention inside HTML copied from an OK editor is recognized', () => {
    const html = `<p data-pm-slice="1 1 []"><span data-user-id="${USER_ID}">Shelby Woods</span> nheokod</p>`;

    expect(commentContentFromClipboardHtml(html, MEMBERS)).toEqual([
      person('Shelby Woods'),
      { type: 'text', text: ' nheokod' },
    ]);
  });

  test('HTML without a mention is left to the plain-text paste', () => {
    expect(commentContentFromClipboardHtml('<p>No mentions <b>here</b></p>', MEMBERS)).toBeNull();
    expect(commentContentFromClipboardHtml('', MEMBERS)).toBeNull();
  });
});

describe('commentContentFromPlainText', () => {
  test('a pasted token of a project member becomes a comment mention with the member name', () => {
    expect(commentContentFromPlainText(`ask <@${USER_ID}> about it`, MEMBERS)).toEqual([
      { type: 'text', text: 'ask ' },
      person('Shelby Woods'),
      { type: 'text', text: ' about it' },
    ]);
  });

  test('line breaks and blank lines are kept as typed', () => {
    expect(commentContentFromPlainText(`first\n\n<@${USER_ID}>\nlast`, MEMBERS)).toEqual([
      { type: 'text', text: 'first' },
      { type: 'hardBreak' },
      { type: 'hardBreak' },
      person('Shelby Woods'),
      { type: 'hardBreak' },
      { type: 'text', text: 'last' },
    ]);
  });

  test('escaped tokens, unknown people and private threads stay literal text', () => {
    expect(commentContentFromPlainText(`literal \\<@${USER_ID}>`, MEMBERS)).toBeNull();
    expect(commentContentFromPlainText('ask <@usr_q9rt2mwx8lpz>', MEMBERS)).toBeNull();
    expect(commentContentFromPlainText(`ask <@${USER_ID}>`, null)).toBeNull();
    expect(commentContentFromPlainText('no tokens here', MEMBERS)).toBeNull();
  });

  test('a member token next to an unknown one converts only the member', () => {
    expect(commentContentFromPlainText(`<@${USER_ID}> and <@usr_q9rt2mwx8lpz>`, MEMBERS)).toEqual([
      person('Shelby Woods'),
      { type: 'text', text: ' and <@usr_q9rt2mwx8lpz>' },
    ]);
  });
});
