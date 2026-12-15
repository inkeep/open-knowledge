import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { PaneCard } from './pane-card';

afterEach(cleanup);

test('revealing something below the fold of a pane leaves the pane itself where it was', () => {
  render(
    <PaneCard pane="editor" style={{ height: 200 }}>
      <div className="h-11 shrink-0">Tabs</div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div style={{ height: 600 }}>Body</div>
      </div>
      <div style={{ height: 400, flexShrink: 0 }}>
        <button type="button" style={{ marginTop: 360 }}>
          Thread card
        </button>
      </div>
    </PaneCard>,
  );
  const card = screen.getByText('Tabs').parentElement;
  if (!card) throw new Error('no pane card rendered');

  screen.getByRole('button', { name: 'Thread card' }).scrollIntoView({ block: 'center' });

  expect(card.scrollTop).toBe(0);
});
