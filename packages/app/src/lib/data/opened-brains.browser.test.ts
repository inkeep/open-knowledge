import { afterEach, expect, test, vi } from 'vitest';
import { pinBrowserLocalBrainId } from '../brain-capabilities';
import { recordPageBrainOpened } from './opened-brains';

interface Sent {
  readonly method: string | undefined;
  readonly url: string;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function answerTheVisit(answer: () => Response): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const request = input instanceof Request ? input : null;
      sent.push({
        method: request?.method ?? init.method,
        url: request?.url ?? String(input),
      });
      return answer();
    }),
  );
  return sent;
}

test('a local tab records its visit on its own origin with the brain it learns at opening', async () => {
  const brainId = '5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69';
  const sent = answerTheVisit(() =>
    Response.json({ brainId, lastOpenedAt: '2026-11-17T03:00:00.000Z' }),
  );

  recordPageBrainOpened();
  pinBrowserLocalBrainId(brainId);
  await vi.waitFor(() =>
    expect(sent).toEqual([
      { method: 'POST', url: `${location.origin}/v1/me/brains/${brainId}/mark-opened` },
    ]),
  );
});
