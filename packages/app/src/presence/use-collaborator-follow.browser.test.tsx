import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, renderHook, waitFor } from '@testing-library/react';
import { Schema } from '@tiptap/pm/model';
import { EditorState } from '@tiptap/pm/state';
import { EditorView } from '@tiptap/pm/view';
import { absolutePositionToRelativePosition, ySyncPlugin, ySyncPluginKey } from '@tiptap/y-tiptap';
import { useState } from 'react';
import { afterEach, assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { markReadOnlyDocumentProvider } from '@/editor/read-only-document';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { requestStopFollowing, useFollowTarget } from './follow-target-store';
import type { HumanParticipant } from './participant-model.ts';
import { remoteCaretPosition, useCollaboratorFollow } from './use-collaborator-follow.ts';

afterEach(() => {
  setBrowserBrainId(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function provider(): HocuspocusProvider {
  const document = new Y.Doc();
  onTestFinished(() => document.destroy());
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

class FakeAwareness {
  readonly states = new Map<number, Record<string, unknown>>();
  private readonly listeners = new Set<() => void>();

  getStates(): Map<number, Record<string, unknown>> {
    return this.states;
  }

  on(_event: 'change', listener: () => void): void {
    this.listeners.add(listener);
  }

  off(_event: 'change', listener: () => void): void {
    this.listeners.delete(listener);
  }

  emit(): void {
    for (const listener of this.listeners) listener();
  }
}

function providerWith(awareness: FakeAwareness): HocuspocusProvider {
  return { awareness } as unknown as HocuspocusProvider;
}

function participant(tabId = 'tab-a', currentDoc = 'one.md', lastActiveAt = 100): HumanParticipant {
  return {
    kind: 'human',
    clientId: 10,
    user: {
      type: 'human',
      name: 'Sam Rivera',
      color: '#2563eb',
      tabId,
      principalId: 'principal-sam',
    },
    tabCount: 1,
    currentDoc,
    lastActiveAt,
  };
}

function systemState(tabId: string, currentDoc: string, lastActiveAt: number) {
  return {
    humanPresence: {
      user: participant(tabId, currentDoc, lastActiveAt).user,
      mode: 'wysiwyg',
      currentDoc,
      lastActiveAt,
    },
  };
}

describe('useCollaboratorFollow', () => {
  test('file-only viewers cannot start Follow even through a direct hook call', () => {
    const doc = new Y.Doc();
    onTestFinished(() => doc.destroy());
    const provider = {
      document: doc,
      awareness: new FakeAwareness(),
    } as unknown as HocuspocusProvider;
    markReadOnlyDocumentProvider(provider);
    const openDocument = vi.fn();
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        activeProvider: provider,
        systemProvider: null,
        activeDocName: 'one.md',
        openDocument,
      }),
    );
    act(() => result.current.startFollowing(participant()));
    expect(result.current.target).toBeNull();
    expect(openDocument).not.toHaveBeenCalled();
  });

  test('disabled Follow cannot start while the authorized file is loading', () => {
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        enabled: false,
        activeProvider: null,
        systemProvider: null,
        activeDocName: 'one.md',
        openDocument: vi.fn(),
      }),
    );
    act(() => result.current.startFollowing(participant()));
    expect(result.current.target).toBeNull();
  });

  test('clicking the followed person again stops following after their active tab changes', () => {
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'one.md', 100));
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName: 'one.md',
        openDocument: vi.fn(),
      }),
    );

    act(() => result.current.startFollowing(participant('tab-a')));
    expect(result.current.target?.user.tabId).toBe('tab-a');

    act(() => result.current.startFollowing(participant('tab-b')));
    expect(result.current.target).toBeNull();
  });

  test('publishes the follow target for the editor frame and stops when the frame asks', () => {
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'one.md', 100));
    const { result } = renderHook(() => ({
      follow: useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName: 'one.md',
        openDocument: vi.fn(),
      }),
      published: useFollowTarget(),
    }));

    act(() => result.current.follow.startFollowing(participant('tab-a')));
    expect(result.current.published?.user.name).toBe('Sam Rivera');

    act(() => requestStopFollowing());
    expect(result.current.follow.target).toBeNull();
    expect(result.current.published).toBeNull();
  });

  test('cancels following on local pointer interaction', () => {
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'one.md', 100));
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName: 'one.md',
        openDocument: vi.fn(),
      }),
    );

    act(() => result.current.startFollowing(participant()));
    expect(result.current.target?.user.tabId).toBe('tab-a');

    act(() => document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })));
    expect(result.current.target).toBeNull();
  });

  test('opens the most recently active tab and follows it across documents', async () => {
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'one.md', 100));
    systemAwareness.states.set(20, systemState('tab-b', 'two.md', 200));
    const openDocument = vi.fn();
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName: 'one.md',
        openDocument,
      }),
    );

    act(() => result.current.startFollowing(participant()));
    expect(result.current.target?.user.tabId).toBe('tab-b');
    await waitFor(() => expect(openDocument).toHaveBeenCalledWith('two.md'));

    systemAwareness.states.set(10, systemState('tab-a', 'three.md', 300));
    act(() => systemAwareness.emit());
    expect(result.current.target?.user.tabId).toBe('tab-a');
    await waitFor(() => expect(openDocument).toHaveBeenLastCalledWith('three.md'));
  });

  test('keeps following through a transient connection gap during document navigation', () => {
    vi.useFakeTimers();
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'one.md', 100));
    const openDocument = vi.fn();
    const { result } = renderHook(() =>
      useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName: 'one.md',
        openDocument,
      }),
    );

    act(() => result.current.startFollowing(participant()));
    systemAwareness.states.clear();
    act(() => systemAwareness.emit());
    expect(result.current.target?.user.tabId).toBe('tab-a');

    systemAwareness.states.set(20, systemState('tab-b', 'two.md', 200));
    act(() => systemAwareness.emit());
    act(() => vi.advanceTimersByTime(0));
    expect(result.current.target?.user.tabId).toBe('tab-b');
    expect(openDocument).toHaveBeenLastCalledWith('two.md');

    act(() => vi.advanceTimersByTime(5_000));
    expect(result.current.target?.user.tabId).toBe('tab-b');
  });

  test('navigates with a render-created openDocument callback without an update loop', async () => {
    const systemAwareness = new FakeAwareness();
    systemAwareness.states.set(10, systemState('tab-a', 'two.md', 200));
    const { result } = renderHook(() => {
      const [activeDocName, setActiveDocName] = useState('one.md');
      const follow = useCollaboratorFollow({
        activeProvider: null,
        systemProvider: providerWith(systemAwareness),
        activeDocName,
        openDocument: (docName) => setActiveDocName(docName),
      });
      return { activeDocName, ...follow };
    });

    act(() => result.current.startFollowing(participant()));
    await waitFor(() => expect(result.current.activeDocName).toBe('two.md'));
    expect(result.current.target?.user.tabId).toBe('tab-a');
  });
});
