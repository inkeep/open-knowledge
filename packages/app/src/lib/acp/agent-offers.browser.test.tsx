import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { type AgentOffer, forgetAgentOffersForTests, useAgentOffer } from './agent-offers';

const STORAGE_KEY = 'ok-acp-agent-offers-v1';

beforeEach(() => {
  localStorage.removeItem(STORAGE_KEY);
  forgetAgentOffersForTests();
});
afterEach(() => {
  cleanup();
  localStorage.removeItem(STORAGE_KEY);
  forgetAgentOffersForTests();
});

test('an open composer shows the offer another window saves', () => {
  const { result } = renderHook(() => useAgentOffer('codex-acp'));
  expect(result.current).toBeNull();

  const offer: AgentOffer = {
    configOptions: [
      {
        id: 'fast',
        name: 'Fast mode',
        category: 'model_config',
        type: 'boolean',
      },
    ],
  };
  const saved = JSON.stringify({ 'codex-acp': offer });
  localStorage.setItem(STORAGE_KEY, saved);
  act(() => {
    window.dispatchEvent(
      new StorageEvent('storage', { key: STORAGE_KEY, newValue: saved, storageArea: localStorage }),
    );
  });

  expect(result.current).toEqual(offer);
});
