import { EditorSelection } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { afterEach, expect, test } from 'vitest';
import { repairFocusAndReadProbe } from './select-all-probe';

const SOURCE_CONTENT_SELECTOR = '.source-editor .cm-content';

const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  document.body.replaceChildren();
});

function mountSourceEditor(doc: string): EditorView {
  const host = document.createElement('div');
  host.className = 'source-editor';
  document.body.append(host);
  const view = new EditorView({ doc, parent: host });
  views.push(view);
  return view;
}

function viewHandlesOn(element: Element): string {
  const handles = Object.keys(element).filter((key) => key.startsWith('cm'));
  return handles.length > 0 ? handles.join(', ') : 'no cm-prefixed property';
}

test('the probe reads a real CodeMirror view through the handle @codemirror/view sets on .cm-content', () => {
  const view = mountSourceEditor('hello world');
  view.dispatch({ selection: EditorSelection.single(0, view.state.doc.length) });

  expect(
    repairFocusAndReadProbe(SOURCE_CONTENT_SELECTOR),
    `repairFocusAndReadProbe resolves the view through cmTile.root.view or cmView.rootView.view on .cm-content, and the installed @codemirror/view sets ${viewHandlesOn(view.contentDOM)} there`,
  ).toMatchObject({ matches: 1, viewSelection: 'covers-document', docEnd: 11 });
});
