import { screen } from '@testing-library/react';
import { assert, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/button';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { FollowFrame } from './FollowFrame';
import type { HumanParticipant } from './participant-model.ts';
import { useCollaboratorFollow } from './use-collaborator-follow.ts';

const person: HumanParticipant = {
  kind: 'human',
  clientId: 7,
  user: { type: 'human', name: 'Keen Rabbit', color: '#FFD2C7', tabId: 'tab-7' },
  tabCount: 1,
  currentDoc: 'notes.md',
  lastActiveAt: 100,
};

withAppStylesheet();

function Harness() {
  const follow = useCollaboratorFollow({
    activeProvider: null,
    systemProvider: null,
    activeDocName: 'notes.md',
    openDocument: () => {},
  });
  return (
    <>
      <Button data-presence-badge="human" onClick={() => follow.startFollowing(person)}>
        Follow
      </Button>
      <div
        data-slot="pane-card"
        data-pane="editor"
        style={{ position: 'relative', width: 400, height: 160, marginTop: 32 }}
      >
        <FollowFrame />
      </div>
    </>
  );
}

async function renderFollowing() {
  const view = renderWithI18n(<Harness />);
  await page.getByRole('button', { name: 'Follow', exact: true }).click();
  await expect
    .element(page.getByRole('button', { name: 'Stop following Keen Rabbit' }))
    .toBeVisible();
  return view;
}

describe('FollowFrame', () => {
  test('renders nothing while no one is followed', () => {
    const { container } = renderWithI18n(<Harness />);
    expect(screen.getByRole('button', { name: 'Follow' })).toBeVisible();
    expect(container.querySelector('[data-follow-frame]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  test('frames the editor and names the followed person in their color', async () => {
    const { container } = await renderFollowing();

    const frame = container.querySelector<HTMLElement>('[data-follow-frame]');
    const panel = container.querySelector<HTMLElement>('[data-pane="editor"]');
    assert(frame && panel, 'the frame and editor card are mounted');
    expect(frame).toHaveStyle({ borderColor: 'rgb(255, 210, 199)' });
    expect(frame.getAttribute('aria-hidden')).toBe('true');
    const frameBox = frame.getBoundingClientRect();
    const panelBox = panel.getBoundingClientRect();
    expect(frameBox.width).toBeGreaterThan(0);
    expect([frameBox.x, frameBox.y, frameBox.width, frameBox.height]).toEqual([
      panelBox.x,
      panelBox.y,
      panelBox.width,
      panelBox.height,
    ]);

    const pill = screen.getByRole('button', { name: 'Stop following Keen Rabbit' });
    expect(pill).toHaveTextContent('Following Keen Rabbit');
    expect(pill).toHaveStyle({ backgroundColor: 'rgb(255, 210, 199)' });
    expect(pill).toHaveAttribute('data-follow-target-doc', 'notes.md');
    expect(screen.getByRole('status')).toHaveTextContent('Following Keen Rabbit');
  });

  test('a press on the pill lands on the pill and ends following', async () => {
    const { container } = await renderFollowing();
    const pill = page.getByRole('button', { name: 'Stop following Keen Rabbit' });
    const clicked = vi.fn();
    pill.element().addEventListener('click', clicked, { once: true });

    await pill.click();

    expect(clicked).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-follow-frame]')).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });
});
