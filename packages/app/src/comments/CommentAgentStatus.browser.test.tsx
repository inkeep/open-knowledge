import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type CommentAgentStatus, CommentAgentStatusLine } from './CommentAgentStatus';

afterEach(() => {
  cleanup();
});

function line(label: string, status: CommentAgentStatus) {
  return (
    <CommentAgentStatusLine
      key={label}
      label={label}
      agentName="claude-acp"
      status={status}
      disabled={false}
      onRetry={null}
      onOpenChat={() => {}}
    />
  );
}

function renderRows(rows: readonly [string, CommentAgentStatus][]): number {
  renderWithI18n(
    <TooltipProvider>
      <div data-testid="rows" className="flex flex-col gap-4">
        {rows.map(([label, status]) => line(label, status))}
      </div>
    </TooltipProvider>,
  );
  return screen.getByTestId('rows').getBoundingClientRect().height;
}

test('a finished request beside a working one is announced as Ready, adds no space and offers no buttons', () => {
  const alone = renderRows([['Claude', 'working']]);
  cleanup();

  const together = renderRows([
    ['Claude', 'working'],
    ['Codex', 'ready'],
  ]);

  expect(screen.getAllByRole('status').map((status) => status.textContent)).toEqual([
    'Claude · Working',
    'Codex · Ready',
  ]);
  expect(alone).toBeGreaterThan(10);
  expect(together).toBe(alone);
  expect(screen.queryByRole('button', { name: 'Open chat with Codex' })).toBeNull();
});
