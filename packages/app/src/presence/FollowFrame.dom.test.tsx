import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Button } from '@/components/ui/button';
import { FollowFrame } from './FollowFrame';
import type { HumanParticipant } from './participant-model.ts';
import { useCollaboratorFollow } from './use-collaborator-follow.ts';

const person: HumanParticipant = {
  kind: 'human',
  clientId: 7,
  user: { type: 'human', name: 'Keen Rabbit', color: '#FFD2C7', tabId: 'tab-7' },
  mode: 'wysiwyg',
  tabCount: 1,
  currentDoc: 'notes.md',
  lastActiveAt: 100,
};

function Harness() {
  const follow = useCollaboratorFollow({
    activeProvider: null,
    systemProvider: null,
    activeDocName: 'notes.md',
    openDocument: vi.fn(),
  });
  return (
    <>
      <Button data-presence-badge="human" onClick={() => follow.startFollowing(person)}>
        Follow
      </Button>
      <FollowFrame />
    </>
  );
}

function renderFollowing() {
  const view = render(<Harness />);
  fireEvent.click(screen.getByRole('button', { name: 'Follow' }));
  return view;
}

afterEach(cleanup);

describe('FollowFrame', () => {
  test('renders nothing while no one is followed', () => {
    const { container } = render(<Harness />);
    expect(container.querySelector('[data-follow-frame]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('frames the editor and names the followed person in their color', () => {
    const { container } = renderFollowing();

    const frame = container.querySelector<HTMLElement>('[data-follow-frame]');
    expect(frame?.style.borderColor).toBe('rgb(255, 210, 199)');
    expect(frame?.getAttribute('aria-hidden')).toBe('true');

    const pill = screen.getByRole('button', { name: 'Stop following Keen Rabbit' });
    expect(pill.textContent).toContain('Following Keen Rabbit');
    expect(pill.style.backgroundColor).toBe('rgb(255, 210, 199)');
    expect(pill.getAttribute('data-follow-target-doc')).toBe('notes.md');
    expect(screen.getByRole('status').textContent).toBe('Following Keen Rabbit');
  });

  test('a press on the pill lands on the pill and ends following', () => {
    const { container } = renderFollowing();
    const pill = screen.getByRole('button', { name: 'Stop following Keen Rabbit' });

    fireEvent.pointerDown(pill);
    expect(pill.isConnected).toBe(true);

    fireEvent.click(pill);
    expect(container.querySelector('[data-follow-frame]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
