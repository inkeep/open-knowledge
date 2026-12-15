import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { sourceModeSetup } from './source-mode-setup.ts';

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mountSource(source: string): EditorView {
  const parent = document.createElement('div');
  document.body.appendChild(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({ doc: source, extensions: [sourceModeSetup] }),
  });
  views.push(view);
  return view;
}

function pictures(view: EditorView) {
  return Array.from(view.contentDOM.querySelectorAll('.cm-specialChar'), (element) => {
    const parent = element.parentNode;
    if (!parent) throw new Error('Expected a mounted control picture');
    const index = Array.from(parent.childNodes).indexOf(element);
    return {
      from: view.posAtDOM(parent, index),
      picture: element.textContent,
      title: element.getAttribute('title'),
      ariaLabel: element.getAttribute('aria-label'),
    };
  });
}

test('source mode draws a named picture for each control character without changing the text', () => {
  const codes = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28,
    29, 30, 31,
  ];
  const source = `😀${codes.map((code) => `a${String.fromCharCode(code)}b`).join(' ')}\nplain\tend\n`;
  const view = mountSource(source);

  const drawn = pictures(view);
  expect(drawn.map(({ from, picture }) => ({ from, picture }))).toEqual(
    codes.map((code, index) => ({
      from: 3 + index * 4,
      picture: String.fromCharCode(0x2400 + code),
    })),
  );
  for (const { title, ariaLabel } of drawn) {
    expect(title).toMatch(/^Control character /);
    expect(ariaLabel).toBe(title);
  }
  expect(view.state.doc.toString()).toBe(source);
});

test('Tab indents the line and keeps focus in the editor, and Shift-Tab takes the indent back out', async () => {
  const view = mountSource('first\nsecond\n');
  view.focus();
  view.dispatch({ selection: { anchor: 'first\n'.length } });

  await userEvent.keyboard('{Tab}');

  expect(view.state.doc.line(2).text).toMatch(/^\s+second$/);
  expect(view.contentDOM.contains(document.activeElement)).toBe(true);

  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');

  expect(view.state.doc.line(2).text).toBe('second');
  expect(view.contentDOM.contains(document.activeElement)).toBe(true);
});
