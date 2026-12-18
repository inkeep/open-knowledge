import { EditorSelection } from '@codemirror/state';
import { type EditorView, runScopeHandlers } from '@codemirror/view';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { cleanup } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import { afterEach, describe, expect, test } from 'vitest';
import { applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { evictCmEditor } from '@/editor/editor-cache';
import { getFullPageCmEntryForDoc, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import {
  enteredAtLineEnd,
  lineContents,
  lineEndIndex,
  replacedOnce,
  TEXT_BYTES_FIXTURES,
  type TextBytesFixture,
  typedAtLineEnd,
} from '../../../core/src/text-bytes-oracle.test-helper.ts';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { pressKey, typeText } from '../../tests/integration/text-doc-editor-rig.test-helper';

const { TextDocEditor } = await import('./TextDocEditor');
const { acquireDocUndoManager } = await import('./doc-undo-manager');
const { MermaidDocEditor } = await import('./MermaidDocEditor');

const mountedPaths: string[] = [];
const disposers: (() => void)[] = [];

afterEach(() => {
  cleanup();
  for (const documentPath of mountedPaths.splice(0)) {
    evictCmEditor(documentPath);
    const entry = getFullPageCmEntryForDoc(documentPath);
    if (entry) unregisterFullPageCmView(documentPath, entry.view);
  }
  for (const dispose of disposers.splice(0)) dispose();
});

function providerFor(document: Y.Doc, name: string): HocuspocusProvider {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  const provider = new HocuspocusProvider({
    websocketProvider,
    name,
    document,
  });
  disposers.push(() => {
    provider.destroy();
    websocketProvider.destroy();
  });
  return provider;
}

function documentHolding(text: string): Y.Doc {
  const document = new Y.Doc();
  document.getText('source').insert(0, text);
  disposers.push(() => document.destroy());
  return document;
}

function registeredView(documentPath: string): EditorView {
  mountedPaths.push(documentPath);
  const view = getFullPageCmEntryForDoc(documentPath)?.view;
  if (!view) throw new Error(`no CodeMirror view is registered for ${documentPath}`);
  return view;
}

function mountEditor(
  documentPath: string,
  document: Y.Doc,
  provider = providerFor(document, documentPath),
): EditorView {
  render(<TextDocEditor documentPath={documentPath} provider={provider} />);
  return registeredView(documentPath);
}

function mountMermaidEditor(
  documentPath: string,
  document: Y.Doc,
  provider = providerFor(document, documentPath),
): EditorView {
  render(<MermaidDocEditor documentPath={documentPath} provider={provider} isSourceMode />);
  return registeredView(documentPath);
}

function mountSourceEditor(
  kind: 'mermaid' | 'text',
  documentPath: string,
  document: Y.Doc,
): EditorView {
  return kind === 'mermaid'
    ? mountMermaidEditor(`${documentPath}.mmd`, document)
    : mountEditor(`${documentPath}.txt`, document);
}

function peerOf(document: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(document));
  disposers.push(() => peer.destroy());
  return peer;
}

function connectPeers(left: Y.Doc, right: Y.Doc): { deliver: () => void } {
  const relay = Symbol('peer relay');
  const pending: { target: Y.Doc; update: Uint8Array }[] = [];
  const forwardTo =
    (target: Y.Doc) =>
    (update: Uint8Array, origin: unknown): void => {
      if (origin !== relay) pending.push({ target, update });
    };
  left.on('update', forwardTo(right));
  right.on('update', forwardTo(left));
  return {
    deliver: () => {
      for (const { target, update } of pending.splice(0)) Y.applyUpdate(target, update, relay);
    },
  };
}

function storedText(document: Y.Doc): string {
  return document.getText('source').toString();
}

function placeCursorAtLineEnd(view: EditorView, line: number): void {
  view.dispatch({ selection: { anchor: view.state.doc.line(line).to } });
}

function editorLines(view: EditorView): string[] {
  return view.state.doc.toJSON();
}

const FIXTURES: readonly TextBytesFixture[] = TEXT_BYTES_FIXTURES;

function fixtureNamed(name: string): TextBytesFixture {
  const fixture = FIXTURES.find((candidate) => candidate.name === name);
  if (!fixture) throw new Error(`the ${name} fixture is missing`);
  return fixture;
}

function linesTheEditorShows(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}

function visibleSourceText(text: string): string {
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function pressUndoShortcut(view: EditorView, redo = false): void {
  const modifier = isMacOS() ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent('keydown', {
    key: 'z',
    shiftKey: redo,
    bubbles: true,
    cancelable: true,
    ...modifier,
  });
  if (!runScopeHandlers(view, event, 'editor')) {
    throw new Error(`the editor's keymap has no ${redo ? 'redo' : 'undo'} binding`);
  }
}

function publishedCursorRange(
  provider: HocuspocusProvider,
  document: Y.Doc,
): { anchor: number; head: number } {
  const cursor: unknown = provider.awareness?.getLocalState()?.cursor;
  if (
    typeof cursor !== 'object' ||
    cursor === null ||
    !('anchor' in cursor) ||
    !('head' in cursor)
  ) {
    throw new Error('the editor published no cursor');
  }
  const anchor = Y.createAbsolutePositionFromRelativePosition(
    Y.createRelativePositionFromJSON(cursor.anchor),
    document,
  );
  const head = Y.createAbsolutePositionFromRelativePosition(
    Y.createRelativePositionFromJSON(cursor.head),
    document,
  );
  if (!anchor || !head) throw new Error('the published cursor does not resolve');
  return { anchor: anchor.index, head: head.index };
}

function publishedCursorHead(provider: HocuspocusProvider, document: Y.Doc): number {
  return publishedCursorRange(provider, document).head;
}

describe('typing in the text editor stores the bytes the user sees', () => {
  test.each(FIXTURES)(
    'a character typed at the end of line 2 of the $name fixture lands before that line ending',
    (fixture) => {
      const document = documentHolding(fixture.text);
      const view = mountEditor(`typed/${fixture.fileName}`, document);

      placeCursorAtLineEnd(view, 2);
      typeText(view, 'X');

      expect(storedText(document)).toBe(typedAtLineEnd(fixture.text, 2, 'X'));
      expect(editorLines(view)).toEqual(lineContents(visibleSourceText(storedText(document))));
    },
  );
});

describe("Enter inserts the file's own line ending", () => {
  test.each(FIXTURES)(
    'Enter at the end of line 2 of the $name fixture inserts its line ending and keeps every other byte',
    (fixture) => {
      const document = documentHolding(fixture.text);
      const view = mountEditor(`entered/${fixture.fileName}`, document);

      placeCursorAtLineEnd(view, 2);
      pressKey(view, 'Enter');
      typeText(view, 'Y');

      const entered = enteredAtLineEnd(fixture, fixture.text, 2);
      expect(storedText(document)).toBe(typedAtLineEnd(entered, 3, 'Y'));
      expect(editorLines(view)).toEqual(lineContents(visibleSourceText(storedText(document))));
    },
  );

  test("Enter on an LF line of a mostly CRLF file inserts CRLF and leaves that line's LF on the line below", () => {
    const fixture = fixtureNamed('mixed endings');
    const document = documentHolding(fixture.text);
    const view = mountEditor(`entered-lf/${fixture.fileName}`, document);

    placeCursorAtLineEnd(view, 1);
    pressKey(view, 'Enter');

    expect(storedText(document)).toBe(enteredAtLineEnd(fixture, fixture.text, 1));
    expect(storedText(document)).toBe(`lf one\r\n\ncrlf one\r\nlf two\ncrlf two\r\ncrlf three\r\n`);
  });
});

describe("a peer's edit while the user types", () => {
  test.each(FIXTURES)(
    'both editors and both stored texts converge on the oracle bytes for the $name fixture',
    (fixture) => {
      const userDocument = documentHolding(fixture.text);
      const peerDocument = peerOf(userDocument);
      const network = connectPeers(userDocument, peerDocument);
      const user = mountEditor(`user/${fixture.fileName}`, userDocument);
      const peer = mountEditor(`peer/${fixture.fileName}`, peerDocument);

      placeCursorAtLineEnd(user, 2);
      pressKey(user, 'Enter');
      typeText(user, 'a');
      placeCursorAtLineEnd(peer, 1);
      typeText(peer, 'b');
      network.deliver();
      typeText(user, 'c');
      typeText(peer, 'd');
      network.deliver();

      const entered = enteredAtLineEnd(fixture, fixture.text, 2);
      const expected = typedAtLineEnd(typedAtLineEnd(entered, 3, 'ac'), 1, 'bd');
      expect(storedText(userDocument)).toBe(expected);
      expect(storedText(peerDocument)).toBe(expected);
      expect(editorLines(user)).toEqual(lineContents(visibleSourceText(expected)));
      expect(editorLines(peer)).toEqual(lineContents(visibleSourceText(expected)));
    },
  );
});

describe('emoji edits never split a surrogate pair', () => {
  const fixture = fixtureNamed('emoji');
  const expected = replacedOnce(fixture.text, '😀', '😁');

  test('typing 😁 over a selected 😀 stores the oracle bytes', () => {
    const document = documentHolding(fixture.text);
    const view = mountEditor(`emoji-typed/${fixture.fileName}`, document);
    const at = view.state.doc.toString().indexOf('😀');

    view.dispatch({ selection: { anchor: at, head: at + '😀'.length } });
    typeText(view, '😁');

    expect(storedText(document)).toBe(expected);
  });

  test('a change read back from the DOM as only the second half of the emoji stores the whole new emoji', () => {
    const document = documentHolding(fixture.text);
    const view = mountEditor(`emoji-dom/${fixture.fileName}`, document);
    const lowHalf = view.state.doc.toString().indexOf('😀') + 1;

    view.dispatch({
      changes: { from: lowHalf, to: lowHalf + 1, insert: '😁'.charAt(1) },
      userEvent: 'input.type',
    });

    expect(storedText(document)).toBe(expected);
    expect(storedText(document)).not.toContain('\uFFFD');
    expect(view.state.doc.toString()).toBe(expected);
  });

  test('a change read back from the DOM as only the first half of the emoji stores the whole new emoji', () => {
    const document = documentHolding(fixture.text);
    const view = mountEditor(`emoji-dom-high/${fixture.fileName}`, document);
    const highHalf = view.state.doc.toString().indexOf('😀');
    const replaced = replacedOnce(fixture.text, '😀', '\u{1F200}');

    view.dispatch({
      changes: { from: highHalf, to: highHalf + 1, insert: '\u{1F200}'.charAt(0) },
      userEvent: 'input.type',
    });

    expect(storedText(document)).toBe(replaced);
    expect(storedText(document)).not.toContain('\uFFFD');
    expect(view.state.doc.toString()).toBe(replaced);
  });

  test("a peer's half-pair emoji change converges with the user's typing", () => {
    const userDocument = documentHolding(fixture.text);
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const user = mountEditor(`emoji-user/${fixture.fileName}`, userDocument);
    const peer = mountEditor(`emoji-peer/${fixture.fileName}`, peerDocument);
    const lowHalf = peer.state.doc.toString().indexOf('😀') + 1;

    placeCursorAtLineEnd(user, 2);
    typeText(user, 'a');
    peer.dispatch({
      changes: { from: lowHalf, to: lowHalf + 1, insert: '😁'.charAt(1) },
      userEvent: 'input.type',
    });
    network.deliver();

    const converged = typedAtLineEnd(expected, 2, 'a');
    expect(storedText(userDocument)).toBe(converged);
    expect(storedText(peerDocument)).toBe(converged);
    expect(editorLines(user)).toEqual(lineContents(visibleSourceText(converged)));
    expect(editorLines(peer)).toEqual(lineContents(visibleSourceText(converged)));
  });
});

describe('line endings changed by another writer', () => {
  test('a remote write that turns one CRLF into LF keeps the editor on the stored lines', () => {
    const fixture = fixtureNamed('CRLF');
    const userDocument = documentHolding(fixture.text);
    const agentDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, agentDocument);
    const user = mountEditor(`agent-lf/${fixture.fileName}`, userDocument);

    agentDocument.getText('source').delete(lineEndIndex(fixture.text, 1), 1);
    network.deliver();

    const normalized = fixture.text.replace('\r\n', '\n');
    expect(storedText(userDocument)).toBe(normalized);
    expect(editorLines(user)).toEqual(lineContents(visibleSourceText(normalized)));
    placeCursorAtLineEnd(user, 2);
    typeText(user, 'X');
    expect(storedText(userDocument)).toBe(typedAtLineEnd(normalized, 2, 'X'));
  });

  test('a remote write that turns one LF into CRLF keeps the editor on the stored lines', () => {
    const fixture = fixtureNamed('BOM');
    const userDocument = documentHolding(fixture.text);
    const agentDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, agentDocument);
    const user = mountEditor(`agent-crlf/${fixture.fileName}`, userDocument);

    agentDocument.getText('source').insert(lineEndIndex(fixture.text, 1), '\r');
    network.deliver();

    const converted = typedAtLineEnd(fixture.text, 1, '\r');
    expect(storedText(userDocument)).toBe(converted);
    expect(editorLines(user)).toEqual(lineContents(visibleSourceText(converted)));
    placeCursorAtLineEnd(user, 2);
    typeText(user, 'X');
    expect(storedText(userDocument)).toBe(typedAtLineEnd(converted, 2, 'X'));
  });
});

describe('files with lone CR line endings', () => {
  test('deleting a line between a CR ending and an LF ending keeps the empty line', () => {
    const document = documentHolding('a\rgone\nb\n');
    const view = mountEditor('lone-cr/delete.txt', document);
    const line = view.state.doc.line(2);

    view.dispatch({ selection: { anchor: line.from, head: line.to } });
    pressKey(view, 'Backspace');

    expect(storedText(document)).toBe('a\r\r\nb\n');
    expect(editorLines(view)).toEqual(['a', '', 'b', '']);
    expect(editorLines(view)).toEqual(linesTheEditorShows(storedText(document)));
  });

  test('Enter at the start of a line after a CR ending adds a line instead of merging the endings', () => {
    const document = documentHolding('a\rb\nc\n');
    const view = mountEditor('lone-cr/enter-after.txt', document);

    view.dispatch({ selection: { anchor: view.state.doc.line(2).from } });
    pressKey(view, 'Enter');

    expect(storedText(document)).toBe('a\r\r\nb\nc\n');
    expect(editorLines(view)).toEqual(['a', '', 'b', 'c', '']);
    expect(editorLines(view)).toEqual(linesTheEditorShows(storedText(document)));
  });

  test('Enter before an LF ending in a mostly CR file adds a line instead of merging the endings', () => {
    const document = documentHolding('a\rb\rc\n');
    const view = mountEditor('lone-cr/enter-before.txt', document);

    placeCursorAtLineEnd(view, 3);
    pressKey(view, 'Enter');

    expect(storedText(document)).toBe('a\rb\rc\r\r\n');
    expect(editorLines(view)).toEqual(['a', 'b', 'c', '', '']);
    expect(editorLines(view)).toEqual(linesTheEditorShows(storedText(document)));
  });
});

describe('undo and presence in a CRLF file', () => {
  test('Edit > Undo restores the bytes and puts the cursor back at the end of the edited line', () => {
    const fixture = fixtureNamed('CRLF');
    const document = documentHolding(fixture.text);
    const view = mountEditor(`undo/${fixture.fileName}`, document);

    placeCursorAtLineEnd(view, 2);
    typeText(view, 'X');
    view.dispatch({ selection: { anchor: 0 } });
    view.contentDOM.dispatchEvent(
      new InputEvent('beforeinput', { inputType: 'historyUndo', bubbles: true, cancelable: true }),
    );

    expect(storedText(document)).toBe(fixture.text);
    expect(editorLines(view)).toEqual(lineContents(visibleSourceText(fixture.text)));
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
  });

  test("the document's undo manager undoing the editor's edit restores the bytes and the cursor", () => {
    const fixture = fixtureNamed('CRLF');
    const document = documentHolding(fixture.text);
    const provider = providerFor(document, 'document-undo');
    const view = mountEditor(`document-undo/${fixture.fileName}`, document, provider);

    placeCursorAtLineEnd(view, 2);
    typeText(view, 'X');
    view.dispatch({ selection: { anchor: 0 } });
    acquireDocUndoManager(provider, document.getText('source')).undo();

    expect(storedText(document)).toBe(fixture.text);
    expect(editorLines(view)).toEqual(lineContents(visibleSourceText(fixture.text)));
    expect(view.state.selection.main.head).toBe(view.state.doc.line(2).to);
  });

  test("a peer's cursor at the end of line 3 is drawn at the end of line 3", () => {
    const fixture = fixtureNamed('CRLF');
    const userDocument = documentHolding(fixture.text);
    const peerDocument = peerOf(userDocument);
    const userProvider = providerFor(userDocument, 'presence-user');
    const peerProvider = providerFor(peerDocument, 'presence-peer');
    const user = mountEditor(`presence/${fixture.fileName}`, userDocument, userProvider);
    const end = Y.createRelativePositionFromTypeIndex(
      peerDocument.getText('source'),
      lineEndIndex(fixture.text, 3),
    );

    peerProvider.awareness?.setLocalStateField('user', { name: 'Peer', color: '#cc3300' });
    peerProvider.awareness?.setLocalStateField('cursor', { anchor: end, head: end });
    if (!peerProvider.awareness || !userProvider.awareness)
      throw new Error('providers have no awareness');
    applyAwarenessUpdate(
      userProvider.awareness,
      encodeAwarenessUpdate(peerProvider.awareness, [peerDocument.clientID]),
      'peer',
    );

    const lines = [...user.contentDOM.querySelectorAll('.cm-line')];
    const caretLine = lines.findIndex((line) => line.querySelector('.cm-ySelectionCaret'));
    expect(caretLine).toBe(2);
    const line = lines[2];
    const caret = line?.querySelector('.cm-ySelectionCaret');
    if (!line || !caret) throw new Error('the peer caret is not drawn');
    const textBeforeCaret = globalThis.document.createRange();
    textBeforeCaret.setStart(line, 0);
    textBeforeCaret.setEndBefore(caret);
    expect(textBeforeCaret.toString()).toBe(lineContents(visibleSourceText(fixture.text))[2]);
  });

  test("the user's cursor at the end of line 2 is published at that line's byte offset", () => {
    const fixture = fixtureNamed('CRLF');
    const document = documentHolding(fixture.text);
    const provider = providerFor(document, 'publish-user');
    provider.awareness?.setLocalStateField('user', { name: 'User', color: '#0033cc' });
    const view = mountEditor(`publish/${fixture.fileName}`, document, provider);

    view.focus();
    placeCursorAtLineEnd(view, 2);

    const cursor: unknown = provider.awareness?.getLocalState()?.cursor;
    if (typeof cursor !== 'object' || cursor === null || !('head' in cursor)) {
      throw new Error('the editor published no cursor');
    }
    const head = Y.createAbsolutePositionFromRelativePosition(
      Y.createRelativePositionFromJSON(cursor.head),
      document,
    );
    expect(head?.index).toBe(lineEndIndex(fixture.text, 2));
  });
});

describe('Mermaid source mode', () => {
  test('a character typed at the end of line 2 of a CRLF diagram lands before that line ending', () => {
    const text = 'graph LR\r\n  A --> B\r\n  B --> C\r\n';
    const document = documentHolding(text);
    render(
      <MermaidDocEditor
        documentPath="diagrams/flow.mmd"
        provider={providerFor(document, 'flow')}
        isSourceMode
      />,
    );
    const view = registeredView('diagrams/flow.mmd');

    placeCursorAtLineEnd(view, 2);
    typeText(view, 'X');

    expect(storedText(document)).toBe(typedAtLineEnd(text, 2, 'X'));
  });
});

describe.each(['text', 'mermaid'] as const)('%s source undo ownership', (kind) => {
  test('keyboard undo removes only local typing while peer and agent edits survive an empty-stack undo', () => {
    const initial = 'alpha\r\nbeta\r\ngamma\r\n';
    const userDocument = documentHolding(initial);
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const view = mountSourceEditor(kind, `owned-undo/${kind}`, userDocument);

    placeCursorAtLineEnd(view, 1);
    typeText(view, ' owner');
    network.deliver();

    const peerText = peerDocument.getText('source');
    peerText.insert(lineEndIndex(peerText.toString(), 2), ' peer');
    network.deliver();

    const userText = userDocument.getText('source');
    userDocument.transact(() => {
      userText.insert(lineEndIndex(userText.toString(), 3), ' agent');
    }, Symbol('agent edit'));

    const withEveryEdit = storedText(userDocument);
    const withoutOwnerEdit = withEveryEdit.replace(' owner', '');

    pressUndoShortcut(view);
    expect(storedText(userDocument)).toBe(withoutOwnerEdit);
    expect(view.state.doc.toString()).toBe(withoutOwnerEdit.replaceAll('\r\n', '\n'));

    pressUndoShortcut(view);
    expect(storedText(userDocument)).toBe(withoutOwnerEdit);
  });
});

describe.each(['text', 'mermaid'] as const)('%s source leading BOM projection', (kind) => {
  test('typing and Select All preserve the hidden leading BOM', () => {
    const document = documentHolding('\uFEFFalpha\r\nbeta\r\n');
    const view = mountSourceEditor(kind, `bom-edit/${kind}`, document);

    expect(view.state.doc.toString()).toBe('alpha\nbeta\n');
    view.dispatch({ selection: { anchor: 0 } });
    typeText(view, 'X');
    expect(storedText(document)).toBe('\uFEFFXalpha\r\nbeta\r\n');

    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    typeText(view, 'replacement');
    expect(storedText(document)).toBe('\uFEFFreplacement');
    expect(view.state.doc.toString()).toBe('replacement');
  });

  test("Enter before the first visible character preserves the BOM and uses the file's CRLF", () => {
    const document = documentHolding('\uFEFFalpha\r\nbeta\r\n');
    const view = mountSourceEditor(kind, `bom-enter/${kind}`, document);

    view.dispatch({ selection: { anchor: 0 } });
    pressKey(view, 'Enter');

    expect(storedText(document)).toBe('\uFEFF\r\nalpha\r\nbeta\r\n');
    expect(view.state.doc.toString()).toBe('\nalpha\nbeta\n');
  });
});

describe('remote leading BOM transitions', () => {
  test('peer removal and re-addition preserve visible content, selection, and source awareness', () => {
    const initial = '\uFEFFalpha\r\nbeta\r\n';
    const userDocument = documentHolding(initial);
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const provider = providerFor(userDocument, 'bom-transition-user');
    provider.awareness?.setLocalStateField('user', { name: 'User', color: '#0033cc' });
    const view = mountEditor('bom-transition.txt', userDocument, provider);

    view.focus();
    view.dispatch({
      selection: EditorSelection.create([
        EditorSelection.cursor(2),
        EditorSelection.range(view.state.doc.line(2).from, view.state.doc.line(2).to),
      ]),
    });
    const visibleSelection = view.state.selection.toJSON();
    expect(view.state.doc.toString()).toBe('alpha\nbeta\n');
    expect(view.state.selection.ranges).toHaveLength(2);
    expect(view.state.selection.main.head).toBe(2);
    expect(publishedCursorHead(provider, userDocument)).toBe(3);

    peerDocument.getText('source').delete(0, 1);
    network.deliver();
    expect(storedText(userDocument)).toBe(initial.slice(1));
    expect(view.state.doc.toString()).toBe('alpha\nbeta\n');
    expect(view.state.selection.toJSON()).toEqual(visibleSelection);
    expect(publishedCursorHead(provider, userDocument)).toBe(2);

    peerDocument.getText('source').insert(0, '\uFEFF');
    network.deliver();
    expect(storedText(userDocument)).toBe(initial);
    expect(view.state.doc.toString()).toBe('alpha\nbeta\n');
    expect(view.state.selection.toJSON()).toEqual(visibleSelection);
    expect(publishedCursorHead(provider, userDocument)).toBe(3);
  });

  test('visible peer edits accompanying BOM transitions preserve logical selection and typing', () => {
    const initial = '\uFEFFalpha\r\nbeta\r\ngamma\r\n';
    const userDocument = documentHolding(initial);
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const provider = providerFor(userDocument, 'bom-visible-transition-user');
    provider.awareness?.setLocalStateField('user', { name: 'User', color: '#0033cc' });
    const view = mountEditor('bom-visible-transition.txt', userDocument, provider);

    view.focus();
    view.dispatch({ selection: EditorSelection.range(10, 6) });
    expect(view.state.sliceDoc(6, 10)).toBe('beta');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 12, head: 8 });

    const peerText = peerDocument.getText('source');
    peerDocument.transact(() => {
      peerText.delete(0, 1);
      peerText.insert(0, 'zero\r\n');
    }, Symbol('peer removes BOM and inserts visible prefix'));
    network.deliver();

    expect(view.state.doc.toString()).toBe('zero\nalpha\nbeta\ngamma\n');
    expect(view.state.selection.main).toMatchObject({ anchor: 15, head: 11 });
    expect(view.state.sliceDoc(11, 15)).toBe('beta');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 17, head: 13 });
    typeText(view, 'B');
    expect(storedText(userDocument)).toBe('zero\r\nalpha\r\nB\r\ngamma\r\n');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 14, head: 14 });
    network.deliver();

    view.dispatch({
      selection: EditorSelection.range(view.state.doc.line(4).to, view.state.doc.line(4).from),
    });
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'gamma',
    );
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 21, head: 16 });

    peerDocument.transact(() => {
      peerText.insert(0, '\uFEFF');
      peerText.delete(1, 'zero\r\n'.length);
    }, Symbol('peer restores BOM and removes visible prefix'));
    network.deliver();

    expect(view.state.doc.toString()).toBe('alpha\nB\ngamma\n');
    expect(view.state.selection.main).toMatchObject({ anchor: 13, head: 8 });
    expect(view.state.sliceDoc(8, 13)).toBe('gamma');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 16, head: 11 });
    typeText(view, 'G');
    expect(storedText(userDocument)).toBe('\uFEFFalpha\r\nB\r\nG\r\n');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 12, head: 12 });
  });

  test('a retained BOM crossing the leading boundary stays projected with peer edits', () => {
    const initial = '\uFEFFalpha\r\nbeta\r\ngamma\r\n';
    const userDocument = documentHolding(initial);
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const provider = providerFor(userDocument, 'bom-boundary-user');
    provider.awareness?.setLocalStateField('user', { name: 'User', color: '#0033cc' });
    const view = mountEditor('bom-boundary.txt', userDocument, provider);

    view.focus();
    view.dispatch({ selection: EditorSelection.range(10, 6) });
    expect(view.state.sliceDoc(6, 10)).toBe('beta');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 12, head: 8 });

    const peerText = peerDocument.getText('source');
    peerText.insert(0, 'peer:');
    network.deliver();

    const prefixed = 'peer:\uFEFFalpha\r\nbeta\r\ngamma\r\n';
    expect(storedText(userDocument)).toBe(prefixed);
    expect(view.state.doc.toString()).toBe(prefixed.replace(/\r\n/g, '\n'));
    expect(view.state.selection.main).toMatchObject({ anchor: 16, head: 12 });
    expect(view.state.sliceDoc(12, 16)).toBe('beta');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 17, head: 13 });
    typeText(view, 'B');
    expect(storedText(userDocument)).toBe('peer:\uFEFFalpha\r\nB\r\ngamma\r\n');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 14, head: 14 });
    network.deliver();

    view.dispatch({
      selection: EditorSelection.range(view.state.doc.line(3).to, view.state.doc.line(3).from),
    });
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'gamma',
    );
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 21, head: 16 });

    peerText.delete(0, 'peer:'.length);
    network.deliver();

    const restored = '\uFEFFalpha\r\nB\r\ngamma\r\n';
    expect(storedText(userDocument)).toBe(restored);
    expect(view.state.doc.toString()).toBe(restored.slice(1).replace(/\r\n/g, '\n'));
    expect(view.state.selection.main).toMatchObject({ anchor: 13, head: 8 });
    expect(view.state.sliceDoc(8, 13)).toBe('gamma');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 16, head: 11 });
    typeText(view, 'G');
    expect(storedText(userDocument)).toBe('\uFEFFalpha\r\nB\r\nG\r\n');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 12, head: 12 });
  });

  test('inserting a second leading BOM hides only the first', () => {
    const userDocument = documentHolding('\uFEFFalpha\r\nbeta\r\n');
    const peerDocument = peerOf(userDocument);
    const network = connectPeers(userDocument, peerDocument);
    const provider = providerFor(userDocument, 'double-bom-user');
    provider.awareness?.setLocalStateField('user', { name: 'User', color: '#0033cc' });
    const view = mountEditor('double-bom.txt', userDocument, provider);

    view.focus();
    view.dispatch({ selection: EditorSelection.range(5, 0) });
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 6, head: 1 });

    peerDocument.getText('source').insert(0, '\uFEFF');
    network.deliver();

    expect(storedText(userDocument)).toBe('\uFEFF\uFEFFalpha\r\nbeta\r\n');
    expect(view.state.doc.toString()).toBe('\uFEFFalpha\nbeta\n');
    expect(view.state.selection.main).toMatchObject({ anchor: 6, head: 1 });
    expect(view.state.sliceDoc(1, 6)).toBe('alpha');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 7, head: 2 });
    typeText(view, 'A');
    expect(storedText(userDocument)).toBe('\uFEFF\uFEFFA\r\nbeta\r\n');
    expect(publishedCursorRange(provider, userDocument)).toEqual({ anchor: 3, head: 3 });
  });
});
