import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, renderHook } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import type { HumanParticipant } from './participant-model.ts';
import { useCollaboratorFollow } from './use-collaborator-follow.ts';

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
