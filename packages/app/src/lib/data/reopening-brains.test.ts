import { describe, expect, it } from 'vitest';
import { withoutReopeningBrains } from './reopening-brains';

describe('withoutReopeningBrains', () => {
  it('keeps the listed brains and reports nothing reopening when none is', () => {
    const ready = { brainId: 'a', status: 'ready' };
    expect(withoutReopeningBrains([ready])).toEqual({ items: [ready], reopening: false });
  });

  it('leaves reopening brains out of the list and reports that some are reopening', () => {
    const ready = { brainId: 'a', status: 'ready' };
    const reopening = { brainId: 'b', status: 'reopening' };
    expect(withoutReopeningBrains([reopening, ready])).toEqual({
      items: [ready],
      reopening: true,
    });
  });
});
