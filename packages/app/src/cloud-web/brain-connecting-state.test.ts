import { describe, expect, it } from 'vitest';
import type { CollabUrlError } from '@/lib/use-collab-url';
import { type BrainConnectingView, brainConnectingView } from './brain-connecting-state';

const network: CollabUrlError = { kind: 'error', code: 'network' };
const unauthorized: CollabUrlError = { kind: 'error', code: 401 };
const forbidden: CollabUrlError = { kind: 'error', code: 403 };
const unavailable: CollabUrlError = { kind: 'error', code: 503 };

describe('brainConnectingView', () => {
  it.each([
    { online: true, terminal: false, error: null, view: { kind: 'connecting', retrying: false } },
    { online: true, terminal: false, error: network, view: { kind: 'connecting', retrying: true } },
    {
      online: true,
      terminal: false,
      error: unauthorized,
      view: { kind: 'connecting', retrying: true },
    },
    { online: false, terminal: false, error: null, view: { kind: 'connecting', retrying: false } },
    { online: false, terminal: false, error: network, view: { kind: 'needs-connection' } },
    { online: false, terminal: true, error: forbidden, view: { kind: 'gave-up' } },
    {
      online: false,
      terminal: false,
      error: unauthorized,
      view: { kind: 'connecting', retrying: true },
    },
    { online: true, terminal: true, error: forbidden, view: { kind: 'gave-up' } },
    { online: true, terminal: true, error: unavailable, view: { kind: 'gave-up' } },
  ] satisfies readonly {
    online: boolean;
    terminal: boolean;
    error: CollabUrlError | null;
    view: BrainConnectingView;
  }[])('online $online, terminal $terminal, error $error.code shows $view.kind', (row) => {
    expect(brainConnectingView(row.online, row.terminal, row.error)).toEqual(row.view);
  });
});
