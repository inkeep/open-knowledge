import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { PresenceBar } from './PresenceBar';
import type { HumanParticipant } from './participant-model';

const state = vi.hoisted(() => ({ guest: true, follow: vi.fn(), reveal: vi.fn() }));

vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    activeProvider: null,
    activeDocName: 'shared',
    systemProvider: null,
    readOnlyDocument: state.guest ? { documentId: 'shared-file' } : undefined,
  }),
}));
vi.mock('./use-collaborator-follow', () => ({
  useCollaboratorFollow: () => ({ target: null, startFollowing: state.follow }),
}));
vi.mock('@/editor/cursor-label-visibility', () => ({ revealCaretLabels: state.reveal }));

const person: HumanParticipant = {
  kind: 'human',
  clientId: 1,
  user: { type: 'human', name: 'Sam', color: '#2563eb', tabId: 'sam-tab', principalId: 'sam' },
  mode: 'wysiwyg',
  tabCount: 1,
  currentDoc: 'shared',
  lastActiveAt: 100,
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  state.guest = true;
});

function showPresence() {
  render(
    <TooltipProvider>
      <PresenceBar current={[person]} crossDoc={[]} />
    </TooltipProvider>,
  );
}

test('Guest avatar is an enabled caret-label action without Follow toggle semantics', () => {
  showPresence();
  const avatar = screen.getByRole('button', { name: 'Sam' });
  expect(avatar.hasAttribute('aria-disabled')).toBe(false);
  expect(avatar.hasAttribute('aria-pressed')).toBe(false);
  fireEvent.click(avatar);
  expect(state.reveal).toHaveBeenCalledWith(person.user);
  expect(state.follow).not.toHaveBeenCalled();
});

test('project member avatar retains the Follow action and toggle semantics', () => {
  state.guest = false;
  showPresence();
  const avatar = screen.getByRole('button', { name: 'Follow Sam' });
  expect(avatar.getAttribute('aria-pressed')).toBe('false');
  fireEvent.click(avatar);
  expect(state.follow).toHaveBeenCalledWith(person);
});
