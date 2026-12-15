import { describe, expect, test } from 'vitest';
import { agentsSplitLayout } from './agents-split-layout';

describe('agentsSplitLayout', () => {
  test.each([
    ['a tall panel stacks the two chats', { width: 420, height: 900 }, 'stacked'],
    ['a wide panel puts them side by side', { width: 1200, height: 400 }, 'side-by-side'],
    [
      'a wide panel too narrow for two columns stacks them when it is tall enough',
      { width: 540, height: 500 },
      'stacked',
    ],
    ['a panel too small either way shows one chat', { width: 420, height: 300 }, 'single'],
  ] as const)('%s', (_label, box, layout) => {
    expect(agentsSplitLayout(box)).toBe(layout);
  });

  test('before the panel is measured, the chats stack', () => {
    expect(agentsSplitLayout(null)).toBe('stacked');
  });
});
