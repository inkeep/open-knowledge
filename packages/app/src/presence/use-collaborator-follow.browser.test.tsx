import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, renderHook } from '@testing-library/react';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, ySyncPlugin, ySyncPluginKey } from '@tiptap/y-tiptap';
import { afterEach, assert, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import type { HumanParticipant } from './participant-model.ts';
import { remoteCaretPosition, useCollaboratorFollow } from './use-collaborator-follow.ts';

const documents: Y.Doc[] = [];

afterEach(() => {
  setBrowserBrainId(null);
  for (const document of documents) document.destroy();
  documents.length = 0;
});

function provider(): HocuspocusProvider {
  const document = new Y.Doc();
  documents.push(document);
  return {
    document,
    awareness: new Awareness(document),
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

const lead: HumanParticipant = {
  kind: 'human',
  clientId: 10,
  user: {
    type: 'human',
    name: 'Lead Person',
    color: '#2563eb',
    tabId: 'tab-lead',
    principalId: 'principal-lead',
  },
  mode: 'wysiwyg',
  tabCount: 1,
  currentDoc: 'handbook/notes',
  lastActiveAt: 100,
};

test('a Brain Viewer can Follow someone editing the page', () => {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor('viewer'));
  const system = provider();
  system.awareness?.setLocalStateField('humanPresence', {
    user: lead.user,
    mode: 'wysiwyg',
    currentDoc: lead.currentDoc,
    lastActiveAt: lead.lastActiveAt,
  });
  const openDocument = vi.fn();
  const { result } = renderHook(() =>
    useCollaboratorFollow({
      activeProvider: provider(),
      systemProvider: system,
      activeDocName: 'handbook/notes',
      openDocument,
    }),
  );
  act(() => result.current.startFollowing(lead));
  expect(result.current.target?.user.name).toBe('Lead Person');
});

const pageSchema = new Schema({
  nodes: {
    doc: { content: 'paragraph+' },
    paragraph: { content: 'text*', toDOM: () => ['p', 0] },
    text: {},
  },
});

function boundPage(text: string): { view: EditorView; caretAt: (pos: number) => unknown } {
  const ydoc = new Y.Doc();
  const fragment = ydoc.getXmlFragment('default');
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  fragment.insert(0, [paragraph]);
  const view = new EditorView(document.createElement('div'), {
    state: EditorState.create({ schema: pageSchema, plugins: [ySyncPlugin(fragment)] }),
  });
  onTestFinished(() => {
    view.destroy();
    ydoc.destroy();
  });
  const caretAt = (pos: number) =>
    Y.relativePositionToJSON(
      absolutePositionToRelativePosition(
        pos,
        fragment,
        ySyncPluginKey.getState(view.state).binding.mapping,
      ),
    );
  return { view, caretAt };
}

function withHalfClock(json: unknown): unknown {
  const position = Y.createRelativePositionFromJSON(json);
  assert(position.item);
  return {
    ...Y.relativePositionToJSON(position),
    item: { client: position.item.client, clock: position.item.clock + 0.5 },
  };
}

test.for<(caretAt: (pos: number) => unknown) => unknown>([
  () => ({}),
  () => ({ item: { client: 7, clock: -1 } }),
  () => ({ type: { client: 7, clock: -1 } }),
  (caretAt) => withHalfClock(caretAt(4)),
])('a collaborator whose caret cannot be placed has nothing to scroll to (case %#)', (unplaced) => {
  const { view, caretAt } = boundPage('hello world');
  const placed = caretAt(4);
  expect(remoteCaretPosition(view, { cursor: { anchor: placed, head: placed } })).toBe(4);

  const head = unplaced(caretAt);
  expect(remoteCaretPosition(view, { cursor: { anchor: head, head } })).toBeNull();
});
