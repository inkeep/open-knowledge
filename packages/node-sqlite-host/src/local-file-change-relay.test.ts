import { describe, expect, it } from 'vitest';
import { createLocalFileChangeRelay } from './local-file-change-relay.ts';

describe('createLocalFileChangeRelay', () => {
  it('delivers changes reported before the runtime is bound once it binds', () => {
    const relay = createLocalFileChangeRelay();
    relay.deliver(['assets/NOTICE']);
    relay.deliver(['assets/NOTICE', 'assets/report.pdf']);
    const received: string[][] = [];
    relay.bind((relPaths) => received.push([...relPaths]));
    expect(received).toEqual([['assets/NOTICE', 'assets/report.pdf']]);
  });

  it('forwards changes straight through after binding and replays nothing', () => {
    const relay = createLocalFileChangeRelay();
    const received: string[][] = [];
    relay.bind((relPaths) => received.push([...relPaths]));
    expect(received).toEqual([]);
    relay.deliver(['assets/NOTICE']);
    relay.deliver(['assets/NOTICE']);
    expect(received).toEqual([['assets/NOTICE'], ['assets/NOTICE']]);
  });
});
