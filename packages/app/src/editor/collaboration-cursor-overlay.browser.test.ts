import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, ySyncPlugin, ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  collaborationCursorOverlayKey,
  collaborationCursorOverlayPlugin,
  type RemoteCaretElements,
  type RemoteCursorUser,
} from './collaboration-cursor-overlay.ts';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports.ts';

const schema = new Schema({
  nodes: {
    doc: { content: '(paragraph | table)+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    table: {
      content: 'tableRow+',
      toDOM: () => ['div', { class: 'tableWrapper' }, ['table', ['tbody', 0]]],
    },
    tableRow: { content: '(tableHeader | tableCell)+', toDOM: () => ['tr', 0] },
    tableHeader: { content: 'text*', toDOM: () => ['th', 0] },
    tableCell: { content: 'text*', toDOM: () => ['td', 0] },
    text: {},
  },
});

function buildCaret(user: RemoteCursorUser, clientId: number): RemoteCaretElements {
  const caret = document.createElement('span');
  caret.className = 'collaboration-cursor__caret';
  caret.style.position = 'absolute';
  caret.style.width = '1px';
  caret.style.borderLeft = `1px solid ${user.color}`;
  caret.dataset.presenceClientId = String(clientId);

  const label = document.createElement('div');
  label.className = 'collaboration-cursor__label';
  label.style.position = 'absolute';
  label.textContent = user.name;
  return { caret, label };
}

function mountCollaborativeEditor(initialText = 'Action Owner Admin') {
  const host = document.createElement('div');
  host.style.position = 'relative';
  host.style.width = '600px';
  host.style.fontFamily = 'sans-serif';
  host.style.fontSize = '16px';
  host.style.lineHeight = '24px';
  document.body.append(host);

  const localDoc = new Y.Doc();
  const remoteDoc = new Y.Doc();
  const localFragment = localDoc.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(initialText)]);
  localFragment.insert(0, [paragraph]);
  Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(localDoc));

  const localAwareness = new Awareness(localDoc);
  const remoteAwareness = new Awareness(remoteDoc);
  remoteAwareness.setLocalStateField('user', { name: 'Alex', color: '#2563eb' });

  const syncAwareness = () => {
    const update = encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]);
    applyAwarenessUpdate(localAwareness, update, 'remote');
  };

  const view = new EditorView(host, {
    state: EditorState.create({
      schema,
      plugins: [
        ySyncPlugin(localFragment),
        collaborationCursorOverlayPlugin(localAwareness, {
          caretBuilder: buildCaret,
          selectionBuilder: (user) => ({
            class: 'collaboration-cursor__selection',
            style: `--presence-fill: ${user.color}`,
          }),
        }),
      ],
    }),
  });

  const setRemoteCursor = (anchorPos: number, headPos = anchorPos) => {
    const ystate = ySyncPluginKey.getState(view.state);
    const anchor = absolutePositionToRelativePosition(
      anchorPos,
      ystate.type,
      ystate.binding.mapping,
    );
    const head = absolutePositionToRelativePosition(headPos, ystate.type, ystate.binding.mapping);
    remoteAwareness.setLocalStateField('cursor', { anchor, head });
    syncAwareness();
  };

  const clearRemoteCursor = () => {
    remoteAwareness.setLocalStateField('cursor', null);
    syncAwareness();
  };

  onTestFinished(() => {
    view.destroy();
    localDoc.destroy();
    remoteDoc.destroy();
  });

  return {
    view,
    host,
    syncAwareness,
    localDoc,
    localAwareness,
    remoteDoc,
    remoteAwareness,
    setRemoteCursor,
    clearRemoteCursor,
  };
}

function mountEditorWithScrolledTable() {
  const scrollHost = document.createElement('div');
  scrollHost.className = DOCUMENT_SCROLL_HOST_CLASS;
  scrollHost.style.overflowY = 'auto';
  scrollHost.style.height = '120px';
  scrollHost.style.width = '600px';

  const host = document.createElement('div');
  host.style.position = 'relative';
  host.style.width = '600px';
  host.style.minHeight = '600px';
  host.style.fontFamily = 'sans-serif';
  host.style.fontSize = '16px';
  host.style.lineHeight = '24px';
  scrollHost.append(host);
  document.body.append(scrollHost);

  const localDoc = new Y.Doc();
  const remoteDoc = new Y.Doc();
  const localFragment = localDoc.getXmlFragment('default');
  const lead = new Y.XmlElement('paragraph');
  lead.insert(0, [new Y.XmlText('Lead')]);
  const table = new Y.XmlElement('table');
  const headerRow = new Y.XmlElement('tableRow');
  const header = new Y.XmlElement('tableHeader');
  header.insert(0, [new Y.XmlText('Header Alpha')]);
  headerRow.insert(0, [header]);
  const bodyRows = Array.from({ length: 12 }, (_, i) => {
    const bodyRow = new Y.XmlElement('tableRow');
    const cell = new Y.XmlElement('tableCell');
    cell.insert(0, [new Y.XmlText(`Row ${i}`)]);
    bodyRow.insert(0, [cell]);
    return bodyRow;
  });
  table.insert(0, [headerRow, ...bodyRows]);
  localFragment.insert(0, [lead, table]);
  Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(localDoc));

  const localAwareness = new Awareness(localDoc);
  const remoteAwareness = new Awareness(remoteDoc);
  remoteAwareness.setLocalStateField('user', { name: 'Alex', color: '#2563eb' });

  const view = new EditorView(host, {
    state: EditorState.create({
      schema,
      plugins: [
        ySyncPlugin(localFragment),
        collaborationCursorOverlayPlugin(localAwareness, {
          caretBuilder: buildCaret,
          selectionBuilder: (user) => ({
            class: 'collaboration-cursor__selection',
            style: `--presence-fill: ${user.color}`,
          }),
        }),
      ],
    }),
  });

  const posInText = (text: string): number => {
    let found = -1;
    view.state.doc.descendants((node, pos) => {
      if (found < 0 && node.isText && node.text === text) found = pos + 1;
      return found < 0;
    });
    assert(found > 0, `no text node "${text}"`);
    return found;
  };

  const setRemoteCursor = (pos: number) => {
    const ystate = ySyncPluginKey.getState(view.state);
    const anchor = absolutePositionToRelativePosition(pos, ystate.type, ystate.binding.mapping);
    remoteAwareness.setLocalStateField('cursor', { anchor, head: anchor });
    applyAwarenessUpdate(
      localAwareness,
      encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]),
      'remote',
    );
  };

  const tableParts = () => {
    const table = view.dom.querySelector('table');
    const headerRow = table?.querySelector('tr');
    const headerCell = headerRow?.querySelector('th');
    assert(table && headerRow && headerCell);
    return { table, headerRow, headerCell };
  };

  const headerHeight = () => tableParts().headerRow.getBoundingClientRect().height;

  const scrollCaretTo = async (pos: number, offsetFromHostTop: number) => {
    for (const animation of tableParts().headerCell.getAnimations()) animation.cancel();
    scrollHost.scrollTop = 0;
    const hostTop = scrollHost.getBoundingClientRect().top;
    const target = Math.round(view.coordsAtPos(pos, 1).top - hostTop - offsetFromHostTop);
    scrollHost.scrollTop = target;
    await expect.poll(() => scrollHost.scrollTop).toBe(target);
    const { table, headerCell } = tableParts();
    const tableTop = table.getBoundingClientRect().top;
    expect(tableTop).toBeLessThan(hostTop);
    headerCell.animate([{ transform: `translateY(${hostTop - tableTop}px)` }], {
      duration: 0,
      fill: 'forwards',
    });
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    expect(
      Math.abs(view.coordsAtPos(pos, 1).top - hostTop - offsetFromHostTop),
    ).toBeLessThanOrEqual(1);
  };

  onTestFinished(() => {
    view.destroy();
    localAwareness.destroy();
    remoteAwareness.destroy();
    localDoc.destroy();
    remoteDoc.destroy();
  });

  return { posInText, setRemoteCursor, scrollCaretTo, headerHeight };
}

function carets(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.collaboration-cursor__caret'));
}

function labels(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>('.collaboration-cursor__label'));
}

describe('collaboration cursor overlay layer', () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  test('publishing the local caret does not schedule another editor update', async () => {
    const active = mountCollaborativeEditor();
    const other = mountCollaborativeEditor();
    const { view, localAwareness } = active;
    view.focus();
    const updates = vi.spyOn(view, 'updateState');
    view.dispatch(view.state.tr.insertText('X'));
    localAwareness.setLocalStateField('lastActiveAt', 42);
    other.setRemoteCursor(4);
    await expect
      .poll(() => other.host.querySelector('.collaboration-cursor__caret'))
      .not.toBeNull();
    expect(localAwareness.getLocalState()?.cursor).toBeTruthy();
    expect(updates).toHaveBeenCalledTimes(1);
    expect(active.host.querySelector('.collaboration-cursor__caret')).toBeNull();
  });

  test('restores a focused selection when local presence is replaced', () => {
    const { view, localAwareness } = mountCollaborativeEditor();
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 6)));
    const cursor = localAwareness.getLocalState()?.cursor;
    expect(cursor).toBeTruthy();
    const updates = vi.spyOn(view, 'updateState');
    localAwareness.setLocalState({ user: { name: 'Resolved' }, lastActiveAt: 42 });
    expect(localAwareness.getLocalState()?.cursor).toEqual(cursor);
    expect(updates).not.toHaveBeenCalled();
    localAwareness.setLocalState(null);
    expect(localAwareness.getLocalState()).toBeNull();
    localAwareness.setLocalState({ user: { name: 'Resolved' } });
    expect(localAwareness.getLocalState()?.cursor).toEqual(cursor);
    view.dom.blur();
    localAwareness.setLocalState({ user: { name: 'Inactive' } });
    expect(localAwareness.getLocalState()?.cursor).toBeUndefined();
  });

  test('restoring local presence publishes the current selection and clears a blurred cursor', () => {
    const { view, localAwareness } = mountCollaborativeEditor();
    view.focus();
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 2, 6)));
    const retained = localAwareness.getLocalState();
    assert(retained?.cursor);
    localAwareness.setLocalState(null);
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 8)));
    localAwareness.setLocalState(retained);
    const current = localAwareness.getLocalState()?.cursor;
    assert(current);
    expect(current).not.toEqual(retained.cursor);
    expect(current.anchor).toEqual(current.head);
    localAwareness.setLocalState(retained);
    expect(localAwareness.getLocalState()?.cursor).toEqual(current);

    localAwareness.setLocalState(null);
    view.dom.blur();
    localAwareness.setLocalState(retained);
    expect(localAwareness.getLocalState()?.cursor).toBeNull();
  });

  test('removing a peer from awareness removes its caret and label', async () => {
    const { setRemoteCursor, remoteAwareness, syncAwareness } = mountCollaborativeEditor();
    setRemoteCursor(4);
    await expect.poll(carets).toHaveLength(1);
    expect(labels()).toHaveLength(1);
    remoteAwareness.setLocalState(null);
    syncAwareness();
    await expect.poll(carets).toHaveLength(0);
    expect(labels()).toHaveLength(0);
  });

  test('typing at a stationary peer caret leaves it before the inserted text', async () => {
    const { view, setRemoteCursor } = mountCollaborativeEditor();
    setRemoteCursor(8);
    await expect.poll(() => carets().length).toBe(1);
    view.dispatch(view.state.tr.insertText('New ', 8));
    expect(collaborationCursorOverlayKey.getState(view.state)?.carets[0]?.head).toBe(8);
  });

  test('a right-associated peer caret follows an insertion at its position', async () => {
    const { view, remoteDoc, remoteAwareness, syncAwareness } = mountCollaborativeEditor();
    const paragraph = remoteDoc.getXmlFragment('default').get(0);
    assert(paragraph instanceof Y.XmlElement);
    const text = paragraph.get(0);
    assert(text instanceof Y.XmlText);
    const position = Y.createRelativePositionFromTypeIndex(text, 7, 0);
    remoteAwareness.setLocalStateField('cursor', { anchor: position, head: position });
    syncAwareness();
    const head = () => collaborationCursorOverlayKey.getState(view.state)?.carets[0]?.head;
    await expect.poll(head).toBe(8);
    view.dispatch(view.state.tr.insertText('New ', 8));
    expect(head()).toBe(12);
  });

  test.each([
    [3, 8],
    [8, 3],
  ])('maps the boundaries of a peer selection from %i to %i', async (anchor, head) => {
    const { view, setRemoteCursor } = mountCollaborativeEditor();
    setRemoteCursor(anchor, head);
    const selection = () => view.dom.querySelector('.collaboration-cursor__selection')?.textContent;
    await expect.poll(selection).toBe('tion ');
    view.dispatch(view.state.tr.insertText('!', 8));
    expect(selection()).toBe('tion ');
    view.dispatch(view.state.tr.insertText('?', 3));
    expect(selection()).toBe('?tion ');
  });

  test('uses the awareness ID to exclude the local cursor after a document ID change', async () => {
    const { view, localDoc, localAwareness, setRemoteCursor } = mountCollaborativeEditor();
    view.focus();
    view.dispatch(view.state.tr.insertText('x'));
    expect(localAwareness.getLocalState()?.cursor).toBeTruthy();
    localDoc.clientID = localAwareness.clientID + 1;
    setRemoteCursor(4);
    await expect.poll(() => labels().map((label) => label.textContent)).toEqual(['Alex']);
  });

  test('ignores malformed peer positions and renders the next valid cursor', async () => {
    const { remoteAwareness, syncAwareness, setRemoteCursor } = mountCollaborativeEditor();
    setRemoteCursor(2);
    await expect.poll(() => carets().length).toBe(1);
    remoteAwareness.setLocalStateField('cursor', { anchor: {}, head: {} });
    syncAwareness();
    await expect.poll(() => carets().length).toBe(0);
    setRemoteCursor(4);
    await expect.poll(() => carets().length).toBe(1);
  });

  test('skips cursor-layer geometry without a remote caret', async () => {
    const geometryReads = vi.spyOn(Element.prototype, 'getBoundingClientRect');
    onTestFinished(() => {
      geometryReads.mockRestore();
    });
    const { view, host, setRemoteCursor, clearRemoteCursor } = mountCollaborativeEditor();

    const layer = host.querySelector('.collaboration-cursor__label-layer');
    assert(layer instanceof HTMLElement);
    expect(view.dom.textContent).toBe('Action Owner Admin');
    expect(layer.childElementCount).toBe(0);
    const layerReads = () =>
      geometryReads.mock.contexts.filter((element) => element === layer).length;
    const mountReads = layerReads();

    setRemoteCursor(4);
    await expect.poll(() => layer.querySelector('.collaboration-cursor__caret')).not.toBeNull();
    expect(layer.querySelector('.collaboration-cursor__label')).not.toBeNull();
    expect(layerReads()).toBeGreaterThan(mountReads);

    clearRemoteCursor();
    await expect.poll(() => layer.childElementCount).toBe(0);
    const beforeEmptyUpdate = layerReads();
    view.dispatch(view.state.tr.setMeta('addToHistory', false));
    const emptyUpdateReads = layerReads() - beforeEmptyUpdate;
    expect(layer.childElementCount).toBe(0);

    const returnPosition = 9;
    setRemoteCursor(returnPosition);
    await expect.poll(() => layer.querySelector('.collaboration-cursor__caret')).not.toBeNull();
    const caret = layer.querySelector('.collaboration-cursor__caret');
    assert(caret instanceof HTMLElement);
    expect(layer.querySelector('.collaboration-cursor__label')).not.toBeNull();
    expect(layerReads()).toBeGreaterThan(beforeEmptyUpdate + emptyUpdateReads);
    const box = caret.getBoundingClientRect();
    const cursor = view.coordsAtPos(returnPosition, 1);
    const marginLeft = Number.parseFloat(getComputedStyle(caret).marginLeft);
    expect(box.height).toBeGreaterThan(0);
    expect(box.left - marginLeft).toBeCloseTo(cursor.left, 0);
    expect(box.top).toBeCloseTo(cursor.top, 0);

    expect({ mountReads, emptyUpdateReads }).toEqual({ mountReads: 0, emptyUpdateReads: 0 });
  });

  test('renders both caret and label in the overlay beside the document without splitting text nodes', async () => {
    const { view, host, setRemoteCursor } = mountCollaborativeEditor();

    setRemoteCursor(4);
    await expect.poll(() => carets().length).toBe(1);

    expect(labels()).toHaveLength(1);
    expect(labels()[0]?.textContent).toBe('Alex');
    expect(view.dom.contains(carets()[0] ?? null)).toBe(false);
    expect(view.dom.contains(labels()[0] ?? null)).toBe(false);
    expect(carets()[0]?.parentElement?.parentElement).toBe(host);
    expect(labels()[0]?.parentElement?.parentElement).toBe(host);
    expect(view.dom.querySelectorAll('p')[0]?.childNodes).toHaveLength(1);
    expect(Number.parseFloat(carets()[0]?.style.height ?? '0')).toBeGreaterThan(10);
  });

  test('keeps one caret and label per peer and drops both when the remote cursor leaves', async () => {
    const { setRemoteCursor, clearRemoteCursor } = mountCollaborativeEditor();

    setRemoteCursor(3);
    await expect.poll(() => carets().length).toBe(1);
    expect(labels()).toHaveLength(1);

    setRemoteCursor(9);
    await expect.poll(() => carets().length).toBe(1);
    expect(labels()).toHaveLength(1);

    clearRemoteCursor();
    await expect.poll(() => carets().length).toBe(0);
    expect(labels()).toHaveLength(0);
  });

  test('reveals the label while the pointer is over its overlay caret', async () => {
    const { setRemoteCursor } = mountCollaborativeEditor();
    setRemoteCursor(5);
    await expect.poll(() => carets().length).toBe(1);

    const [caret] = carets();
    const [label] = labels();
    caret?.dispatchEvent(new Event('pointerenter'));
    expect(label?.classList.contains('is-caret-hovered')).toBe(true);

    caret?.dispatchEvent(new Event('pointerleave'));
    expect(label?.classList.contains('is-caret-hovered')).toBe(false);
  });

  test('emits an inline selection decoration only for non-empty remote selections', async () => {
    const { view, setRemoteCursor } = mountCollaborativeEditor();

    setRemoteCursor(4, 4);
    await expect.poll(() => carets().length).toBe(1);
    expect(view.dom.querySelectorAll('.collaboration-cursor__selection')).toHaveLength(0);

    setRemoteCursor(2, 7);
    await expect
      .poll(() => view.dom.querySelectorAll('.collaboration-cursor__selection').length)
      .toBe(1);
  });

  test('maps the remote caret forward when local text is inserted before it', async () => {
    const { view, setRemoteCursor } = mountCollaborativeEditor();

    setRemoteCursor(8);
    await expect.poll(() => carets().length).toBe(1);
    const beforeLeft = carets()[0]?.getBoundingClientRect().left ?? 0;

    view.dispatch(view.state.tr.insertText('Prefix ', 1));
    await expect
      .poll(() => carets()[0]?.getBoundingClientRect().left ?? 0)
      .toBeGreaterThan(beforeLeft + 20);
  });

  test('recomputes the remote caret position after a remote Y.Doc edit before it', async () => {
    const { localDoc, remoteDoc, setRemoteCursor } = mountCollaborativeEditor();

    setRemoteCursor(8);
    await expect.poll(() => carets().length).toBe(1);
    const beforeLeft = carets()[0]?.getBoundingClientRect().left ?? 0;

    const remoteParagraph = remoteDoc.getXmlFragment('default').get(0) as Y.XmlElement;
    const remoteText = remoteParagraph.get(0) as Y.XmlText;
    remoteDoc.transact(() => {
      remoteText.insert(0, 'Remote ');
    });
    Y.applyUpdate(localDoc, Y.encodeStateAsUpdate(remoteDoc), 'remote');

    await expect
      .poll(() => carets()[0]?.getBoundingClientRect().left ?? 0)
      .toBeGreaterThan(beforeLeft + 20);
  });

  test('reconciles a table header caret after a scroll-event rAF transform settles', async () => {
    const scrollContainer = document.createElement('div');
    scrollContainer.style.overflowY = 'auto';
    scrollContainer.style.height = '120px';
    scrollContainer.style.width = '600px';

    const host = document.createElement('div');
    host.style.position = 'relative';
    host.style.width = '600px';
    host.style.minHeight = '600px';
    host.style.fontFamily = 'sans-serif';
    host.style.fontSize = '16px';
    host.style.lineHeight = '24px';
    scrollContainer.append(host);
    document.body.append(scrollContainer);

    const localDoc = new Y.Doc();
    const remoteDoc = new Y.Doc();
    const localFragment = localDoc.getXmlFragment('default');
    const lead = new Y.XmlElement('paragraph');
    lead.insert(0, [new Y.XmlText('Lead')]);
    const table = new Y.XmlElement('table');
    const row = new Y.XmlElement('tableRow');
    const header = new Y.XmlElement('tableHeader');
    header.insert(0, [new Y.XmlText('Header Alpha')]);
    row.insert(0, [header]);
    const bodyRows: Y.XmlElement[] = [];
    for (let i = 0; i < 12; i += 1) {
      const bodyRow = new Y.XmlElement('tableRow');
      const cell = new Y.XmlElement('tableCell');
      cell.insert(0, [new Y.XmlText(`Row ${i}`)]);
      bodyRow.insert(0, [cell]);
      bodyRows.push(bodyRow);
    }
    table.insert(0, [row, ...bodyRows]);
    localFragment.insert(0, [lead, table]);
    Y.applyUpdate(remoteDoc, Y.encodeStateAsUpdate(localDoc));

    const localAwareness = new Awareness(localDoc);
    const remoteAwareness = new Awareness(remoteDoc);
    remoteAwareness.setLocalStateField('user', { name: 'Alex', color: '#2563eb' });

    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        plugins: [
          ySyncPlugin(localFragment),
          collaborationCursorOverlayPlugin(localAwareness, {
            caretBuilder: buildCaret,
            selectionBuilder: (user) => ({
              class: 'collaboration-cursor__selection',
              style: `--presence-fill: ${user.color}`,
            }),
          }),
        ],
      }),
    });

    const ystate = ySyncPluginKey.getState(view.state);
    const headerPos = 12;
    const anchor = absolutePositionToRelativePosition(
      headerPos,
      ystate.type,
      ystate.binding.mapping,
    );
    remoteAwareness.setLocalStateField('cursor', { anchor, head: anchor });
    applyAwarenessUpdate(
      localAwareness,
      encodeAwarenessUpdate(remoteAwareness, [remoteDoc.clientID]),
      'remote',
    );

    await expect.poll(() => carets().length).toBe(1);
    const th = view.dom.querySelector<HTMLElement>('th');
    expect(th).not.toBeNull();
    const beforeCaretStyleTop = Number.parseFloat(carets()[0]?.style.top ?? '0');
    const beforeHeaderRectTop = th?.getBoundingClientRect().top ?? 0;

    let freezeApplied = false;
    const onScroll = () => {
      requestAnimationFrame(() => {
        if (th) {
          th.animate([{ transform: `translateY(${scrollContainer.scrollTop}px)` }], {
            duration: 0,
            fill: 'forwards',
          });
          freezeApplied = true;
        }
      });
    };
    scrollContainer.addEventListener('scroll', onScroll, { passive: true });

    scrollContainer.scrollTop = 120;

    await expect.poll(() => freezeApplied).toBe(true);
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );

    const coords = view.coordsAtPos(headerPos, 1);
    const caretRect = carets()[0]?.getBoundingClientRect();
    const afterCaretStyleTop = Number.parseFloat(carets()[0]?.style.top ?? '0');
    const afterHeaderRectTop = th?.getBoundingClientRect().top ?? 0;
    expect(scrollContainer.scrollTop).toBe(120);
    expect(Math.abs(afterHeaderRectTop - beforeHeaderRectTop)).toBeLessThanOrEqual(2);
    expect(afterCaretStyleTop - beforeCaretStyleTop).toBeGreaterThan(100);
    expect(caretRect).toBeDefined();
    expect(Math.abs((caretRect?.top ?? 0) - coords.top)).toBeLessThanOrEqual(2);

    scrollContainer.removeEventListener('scroll', onScroll);
    view.destroy();
    localAwareness.destroy();
    remoteAwareness.destroy();
  });

  test('hides a body-row caret and its label while the pinned table header covers them', async () => {
    const { posInText, setRemoteCursor, scrollCaretTo, headerHeight } =
      mountEditorWithScrolledTable();
    const rowPos = posInText('Row 5');
    setRemoteCursor(rowPos);
    await expect.poll(() => labels().length).toBe(1);
    const labelHeight = labels()[0]?.offsetHeight ?? 0;
    expect(labelHeight).toBeGreaterThan(0);
    const clearOfHeader = headerHeight() + labelHeight + 12;

    await scrollCaretTo(rowPos, clearOfHeader);
    await expect.poll(() => carets()[0]?.style.visibility).toBe('');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('');

    await scrollCaretTo(rowPos, headerHeight() + 4);
    await expect.poll(() => carets()[0]?.style.visibility).toBe('');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('hidden');

    await scrollCaretTo(rowPos, 2);
    await expect.poll(() => carets()[0]?.style.visibility).toBe('hidden');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('hidden');

    await scrollCaretTo(rowPos, clearOfHeader);
    await expect.poll(() => carets()[0]?.style.visibility).toBe('');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('');
  });

  test('keeps a caret in the pinned table header visible with its label', async () => {
    const { posInText, setRemoteCursor, scrollCaretTo, headerHeight } =
      mountEditorWithScrolledTable();
    setRemoteCursor(posInText('Row 5'));
    await expect.poll(() => carets().length).toBe(1);
    await scrollCaretTo(posInText('Row 5'), headerHeight() + 4);
    await expect.poll(() => carets()[0]?.style.visibility).toBe('');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('hidden');

    setRemoteCursor(posInText('Header Alpha'));
    await expect.poll(() => carets()[0]?.style.visibility).toBe('');
    await expect.poll(() => labels()[0]?.style.visibility).toBe('');
  });

  test('follows the document when moved to a new parent without a transaction and cleans up on destroy', async () => {
    const { view, host, setRemoteCursor } = mountCollaborativeEditor();
    setRemoteCursor(5);
    await expect.poll(() => carets().length).toBe(1);

    const nextHost = document.createElement('div');
    nextHost.style.position = 'relative';
    nextHost.style.width = '480px';
    document.body.append(nextHost);

    nextHost.append(view.dom);

    await expect
      .poll(() => nextHost.querySelector('.collaboration-cursor__label-layer')?.parentElement)
      .toBe(nextHost);
    expect(host.querySelector('.collaboration-cursor__label-layer')).toBeNull();
    expect(view.dom.querySelector('.collaboration-cursor__label-layer')).toBeNull();
    expect(carets()).toHaveLength(1);
    expect(labels()).toHaveLength(1);

    view.destroy();
    expect(carets()).toHaveLength(0);
    expect(labels()).toHaveLength(0);
    expect(nextHost.querySelector('.collaboration-cursor__label-layer')).toBeNull();
  });
});
