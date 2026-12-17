// @vitest-environment jsdom

import * as actualLinguiMacro from '@lingui/react/macro';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import type { PassageAttachment } from '@/lib/acp/passage-attachment';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';

const PASSAGE_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const OTHER_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const revealPassage = vi.fn();
vi.doMock('@/editor/reveal-passage', () => ({ revealPassage }));
vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
const { PassageCard } = await import('./PassageCard');

const markdown = '**Review <@usr_7km2xp9qa4ls>** and <@usr_unknown12345>';
const passage: PassageAttachment = Object.freeze({
  kind: 'blob',
  data: markdown,
  textPayload: true,
  mimeType: 'text/markdown',
  name: 'testing',
  source: { docName: 'testing', selection: { kind: 'anchor', markdown } },
  note: 'hi',
});
let originalFetch: typeof fetch;
let personName: string;

beforeEach(() => {
  personName = 'Alex *Support* <Team>';
  setBrowserBrainId(PASSAGE_BRAIN_ID);
  setCommentsAvailable(true);
  originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () =>
    Response.json({
      candidates: [
        {
          userId: 'usr_7km2xp9qa4ls',
          displayName: personName,
          email: null,
          mentionToken: '<@usr_7km2xp9qa4ls>',
        },
      ],
      people: [{ userId: 'usr_7km2xp9qa4ls', displayName: personName, removed: false }],
    }),
  );
});

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
  __resetMentionDirectoryForTests();
  setBrowserBrainId(null);
  setCommentsAvailable(false);
  localStorage.clear();
  focusManager.setEventListener(() => () => {});
  vi.restoreAllMocks();
  revealPassage.mockClear();
});

function renderCard(placement: 'composer' | 'message' = 'composer', data = passage) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const props = placement === 'composer' ? { placement, onRemove: vi.fn() } : { placement };
  return render(
    <QueryClientProvider client={client}>
      <PassageCard passage={data} testId="passage" {...props} />
    </QueryClientProvider>,
  );
}

describe('person mentions in Ask AI passage cards', () => {
  test.each(['composer', 'message'] as const)(
    '%s shows names without changing the attachment or navigation anchor',
    async (placement) => {
      renderCard(placement);
      expect(await screen.findByText('Review Alex *Support* <Team> and Unknown user')).toBeTruthy();
      expect(screen.getByText('hi')).toBeTruthy();
      fireEvent.click(screen.getByTestId('passage-open'));
      expect(revealPassage).toHaveBeenCalledWith({
        documentPath: 'testing',
        selection: passage.source.selection,
        text: markdown,
      });
      expect(passage.data).toBe(markdown);
      expect(passage.source.selection).toEqual({ kind: 'anchor', markdown });
    },
  );

  test('leaves code and escaped tokens literal without loading the directory', () => {
    renderCard('composer', { ...passage, data: '`<@usr_7km2xp9qa4ls>` and \\<@usr_unknown12345>' });
    expect(screen.getByText('<@usr_7km2xp9qa4ls> and <@usr_unknown12345>')).toBeTruthy();
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test('shows Unknown when the directory is unavailable', async () => {
    globalThis.fetch = vi.fn(async () => Response.json({}, { status: 500 }));
    renderCard();
    expect(await screen.findByText('Review Unknown user and Unknown user')).toBeTruthy();
    expect(globalThis.fetch).toHaveBeenCalled();
    expect(screen.queryByText(markdown)).toBeNull();
  });

  test('shows a placeholder until the project directory becomes available', async () => {
    __resetCommentsAvailabilityForTests();
    renderCard();
    expect(screen.getByText('Review … and …')).toBeTruthy();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    act(() => setCommentsAvailable(true));
    expect(await screen.findByText('Review Alex *Support* <Team> and Unknown user')).toBeTruthy();
  });

  test('shows a placeholder while the member list is first read', async () => {
    let release: () => void = () => {};
    globalThis.fetch = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          release = () =>
            resolve(
              Response.json({
                candidates: [
                  {
                    userId: 'usr_7km2xp9qa4ls',
                    displayName: personName,
                    email: null,
                    mentionToken: '<@usr_7km2xp9qa4ls>',
                  },
                ],
                people: [{ userId: 'usr_7km2xp9qa4ls', displayName: personName, removed: false }],
              }),
            );
        }),
    );
    renderCard();
    expect(screen.getByText('Review … and …')).toBeTruthy();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    act(() => release());
    expect(await screen.findByText('Review Alex *Support* <Team> and Unknown user')).toBeTruthy();
  });

  test('refreshes names when returning to the app', async () => {
    routeQueryFocusToReturns(focusManager);
    renderCard();
    expect(await screen.findByText('Review Alex *Support* <Team> and Unknown user')).toBeTruthy();
    personName = 'Alexandra';
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    act(() => window.dispatchEvent(new Event('focus')));
    expect(await screen.findByText('Review Alexandra and Unknown user')).toBeTruthy();
  });

  test('resolves people again when the project changes', async () => {
    renderCard();
    expect(await screen.findByText('Review Alex *Support* <Team> and Unknown user')).toBeTruthy();
    personName = 'Jordan';
    act(() => setBrowserBrainId(OTHER_BRAIN_ID));
    expect(await screen.findByText('Review Jordan and Unknown user')).toBeTruthy();
  });
});
