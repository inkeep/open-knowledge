import type { HocuspocusProvider } from '@hocuspocus/provider';
import { within } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { FULL_PAGE_CM_HOST_SELECTORS } from '@/editor/document-scrollports';
import { getFullPageCmEntryForDoc, getMarkdownSourceViewForDoc } from '@/editor/full-page-cm-views';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { TextDocEditor } from './TextDocEditor';

const DOC_NAME = 'notes/scratch.txt';

const HOST_SELECTOR = FULL_PAGE_CM_HOST_SELECTORS.textDocEditor;

function mountTextDocEditor(documentPath = DOC_NAME) {
  const document = new Y.Doc();
  const awareness = new Awareness(document);
  const provider = {
    document,
    awareness,
    on() {},
    off() {},
  } as unknown as HocuspocusProvider;
  const view = renderWithI18n(<TextDocEditor documentPath={documentPath} provider={provider} />);
  onTestFinished(() => {
    view.unmount();
    awareness.destroy();
    document.destroy();
  });
  return view;
}

const CONTROL_DOC_NAME = 'notes/c1\u0085ctl.txt';

describe('TextDocEditor accessible name', () => {
  test('shows a control character in the file name as a visible escape', () => {
    const { container } = mountTextDocEditor(CONTROL_DOC_NAME);

    const labels = [...container.querySelectorAll('[aria-label]')].map((element) =>
      element.getAttribute('aria-label'),
    );
    expect(labels).toContain('c1\\u0085ctl.txt — text editor');
    expect(labels.join('')).not.toContain('\u0085');
  });
});

describe('TextDocEditor host contract', () => {
  test('names the CodeMirror textbox', async () => {
    const { container, unmount } = mountTextDocEditor();

    expect(
      await within(container).findByRole('textbox', { name: 'scratch.txt — text editor' }),
    ).toBe(container.querySelector('.cm-content'));

    unmount();
  });

  test('renders the host attribute used by the composer-inset selector', () => {
    const { container, unmount } = mountTextDocEditor();

    expect(container.querySelector(HOST_SELECTOR)).not.toBeNull();

    unmount();
  });

  test('registers its CodeMirror under the textDocEditor host while it is mounted', () => {
    const { container, unmount } = mountTextDocEditor();

    const entry = getFullPageCmEntryForDoc(DOC_NAME);

    expect(
      entry,
      'an editable text doc that registers nothing is unreachable from the composer caret reveal, ' +
        'so opening the composer over a mid-document caret buries it',
    ).not.toBeNull();
    expect(entry?.host).toBe('textDocEditor');
    expect(
      entry?.view.scrollDOM,
      'the registered view must be the CodeMirror this component mounted, and its scrollDOM must ' +
        'be the element the textDocEditor scrollport selector matches',
    ).toBe(container.querySelector(`${HOST_SELECTOR} .cm-scroller`));

    unmount();
  });

  test('leaves the markdown source-editor accessor empty', () => {
    mountTextDocEditor();
    expect(getFullPageCmEntryForDoc(DOC_NAME)).not.toBeNull();

    expect(
      getMarkdownSourceViewForDoc(DOC_NAME),
      'a text doc CodeMirror holds no markdown, so the markdown outline and landing resolvers must ' +
        'not find it here',
    ).toBeNull();
  });

  test('unregisters its CodeMirror when it unmounts', () => {
    const { unmount } = mountTextDocEditor();
    expect(getFullPageCmEntryForDoc(DOC_NAME)).not.toBeNull();

    unmount();

    expect(
      getFullPageCmEntryForDoc(DOC_NAME),
      'a registration that outlives its view leaves the reveal scrolling a destroyed CodeMirror',
    ).toBeNull();
  });
});
