import { describe, expect, test, vi } from 'vitest';
import { createDeepLinkDelivery } from './deep-link-delivery.ts';

const first = {
  kind: 'doc' as const,
  doc: 'first',
  cloudProjectUrl: 'https://cloud/projects/a',
  anchor: 'heading',
};
const second = { ...first, doc: 'second', anchor: 'other' };

describe('Cloud deep-link renderer readiness', () => {
  test('buffers before mounting, keeps latest intent and drains exactly once', () => {
    const delivery = createDeepLinkDelivery();
    const subscriber = vi.fn();
    delivery.receive(first);
    delivery.receive(second);
    const unsubscribe = delivery.subscribe(subscriber);
    expect(subscriber.mock.calls).toEqual([[second]]);
    unsubscribe();
    delivery.subscribe(subscriber);
    expect(subscriber).toHaveBeenCalledTimes(1);
    delivery.receive(first);
    expect(subscriber.mock.calls).toEqual([[second], [first]]);
  });

  test('does not buffer legacy local-share delivery', () => {
    const delivery = createDeepLinkDelivery();
    delivery.receive({ doc: 'local', kind: 'doc' });
    const subscriber = vi.fn();
    delivery.subscribe(subscriber);
    expect(subscriber).not.toHaveBeenCalled();
  });
});
