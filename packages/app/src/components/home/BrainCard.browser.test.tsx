import { I18nProvider } from '@lingui/react';
import { render, screen, waitFor, within } from '@testing-library/react';
import { SettingsIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { i18n } from '@/lib/i18n';
import { BrainCard, BrainCardList } from './BrainCard';
import { BrainPreview } from './BrainPreview';

function renderCards(cards: ReactNode) {
  render(
    <I18nProvider i18n={i18n}>
      <BrainCardList>{cards}</BrainCardList>
    </I18nProvider>,
  );
}

function recordRightClicksReachingThePage() {
  const reached: { readonly card: string; readonly defaultPrevented: boolean }[] = [];
  const onContextMenu = (event: MouseEvent) => {
    const card = event.target instanceof Element ? event.target.closest('li') : null;
    reached.push({ card: card?.textContent ?? '', defaultPrevented: event.defaultPrevented });
    event.preventDefault();
  };
  document.addEventListener('contextmenu', onContextMenu);
  onTestFinished(() => document.removeEventListener('contextmenu', onContextMenu));
  return reached;
}

describe('BrainCard', () => {
  test("names its link after the brain, and hides the cover's initial from screen readers", () => {
    renderCards(
      <BrainCard name="Handbook" seed="p1" title={<a href="/acme/handbook">Handbook</a>} />,
    );

    expect(screen.getByRole('link', { name: 'Handbook' })).toHaveAttribute(
      'href',
      '/acme/handbook',
    );
    const card = screen.getByRole('listitem');
    expect(card.textContent).toBe('HHandbook');
    expect(within(card).getByText('H').closest('[aria-hidden="true"]')).not.toBeNull();
  });

  test('shows a preview of a page in place of the initial, hidden from screen readers', () => {
    renderCards(
      <BrainCard
        name="Handbook"
        seed="p1"
        title="Handbook"
        preview={
          <BrainPreview
            blocks={[
              { kind: 'h1', text: 'Team handbook' },
              { kind: 'task', text: 'Get a badge', done: true },
            ]}
          />
        }
      />,
    );

    const card = screen.getByRole('listitem');
    expect(card.textContent).toBe('Team handbookGet a badgeHandbook');
    expect(within(card).getByText('Team handbook').closest('[aria-hidden="true"]')).not.toBeNull();
  });

  test('a card handed no menu has no more button, and a right-click on it opens no menu', async () => {
    renderCards(
      <>
        <BrainCard name="Handbook" seed="p1" title={<a href="/acme/handbook">Handbook</a>} />
        <BrainCard
          name="Atlas"
          seed="p2"
          title={<a href="/acme/atlas">Atlas</a>}
          menu={[
            [{ label: 'Settings', icon: <SettingsIcon aria-hidden="true" />, onSelect: vi.fn() }],
          ]}
        />
      </>,
    );
    const [handbook, atlas] = screen.getAllByRole('listitem') as [HTMLElement, HTMLElement];
    const rightClicks = recordRightClicksReachingThePage();

    expect(within(atlas).getByRole('button', { name: 'More actions for Atlas' })).toBeVisible();
    expect(within(handbook).queryAllByRole('button')).toEqual([]);
    await userEvent.click(atlas, { button: 'right' });
    expect(await screen.findByRole('menuitem', { name: 'Settings' })).toBeVisible();
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await userEvent.click(handbook, { button: 'right' });

    expect(rightClicks).toEqual([{ card: 'HHandbook', defaultPrevented: false }]);
    expect(screen.queryByRole('menu')).toBeNull();
  });
});
