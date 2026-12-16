// @vitest-environment jsdom

import * as actualLinguiMacro from '@lingui/react/macro';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import {
  __resetMentionDirectoryForTests,
  loadMentionPeople,
} from '@/editor/mentions/mention-discovery';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
const { useMentionName } = await import('./use-mention-name');

const userId = 'usr_7km2xp9qa4ls';
let originalFetch: typeof fetch;
let release: () => void = () => {};

beforeEach(() => {
  setBrowserBrainId('mention-name-project');
  setCommentsAvailable(true);
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(
    () =>
      new Promise<Response>((resolve) => {
        release = () =>
          resolve(
            Response.json({
              candidates: [
                { userId, displayName: 'Alex', email: null, mentionToken: `<@${userId}>` },
              ],
              people: [{ userId, displayName: 'Alex', removed: false }],
              peopleComplete: false,
            }),
          );
      }),
  );
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
});

test('shows the loading placeholder while the member list is first read', async () => {
  const { result } = renderHook(() => useMentionName(true));
  expect(result.current(userId)).toBe('…');
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
  act(() => release());
  await waitFor(() => expect(result.current(userId)).toBe('Alex'));
});

test('never hands the loading placeholder to a caller that opts out of it', async () => {
  const { result } = renderHook(() => useMentionName(true, { showLoading: false }));
  expect(result.current(userId)).toBe('Unknown user');
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
  act(() => release());
  await waitFor(() => expect(result.current(userId)).toBe('Alex'));
});

test('settles to Unknown when the project turns out to have no member list', () => {
  __resetCommentsAvailabilityForTests();
  const { result } = renderHook(() => useMentionName(true));
  expect(result.current(userId)).toBe('…');
  act(() => setCommentsAvailable(false));
  expect(result.current(userId)).toBe('Unknown user');
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

test('a person missing from a loaded list stays Unknown while the list is read again', async () => {
  const { result } = renderHook(() => useMentionName(true));
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(1));
  act(() => release());
  await waitFor(() => expect(result.current(userId)).toBe('Alex'));
  act(() => void loadMentionPeople({ revalidate: true }));
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledTimes(2));
  expect(result.current('usr_removed12345')).toBe('Unknown user');
});
