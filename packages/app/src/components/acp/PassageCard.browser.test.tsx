import { EditorView } from '@codemirror/view';
import { focusManager } from '@tanstack/react-query';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { __resetCommentsAvailabilityForTests, setCommentsAvailable } from '@/comments/provider';
import { fullPageCmCommands } from '@/editor/full-page-cm-commands';
import { registerFullPageCmView, unregisterFullPageCmView } from '@/editor/full-page-cm-views';
import { __resetMentionDirectoryForTests } from '@/editor/mentions/mention-discovery';
import { revealPassage } from '@/editor/reveal-passage';
import { __resetScrollRestoreCoordination } from '@/editor/scroll-restore-coordination';
import { commentPassageAttachment } from '@/lib/acp/passage-attachment';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { routeQueryFocusToReturns } from '@/lib/return-refresh';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { PassageCard } from './PassageCard';

vi.mock(import('@/editor/reveal-passage'), { spy: true });

withAppStylesheet();

const PASSAGE_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const OTHER_BRAIN_ID = '0a0b0c0d-0000-4000-8000-000000000002';
const documentPath = 'notes/testing.md';
const markdown = '**Review <@usr_7km2xp9qa4ls>** and <@usr_unknown12345>';
const passage = Object.freeze({ ...commentPassageAttachment(documentPath, markdown), note: 'hi' });
const preview = 'Review Alex *Support* <Team> and Unknown user';

function directory(displayName = 'Alex *Support* <Team>') {
  return Response.json({
    candidates: [
      {
        userId: 'usr_7km2xp9qa4ls',
        displayName,
        email: null,
        mentionToken: '<@usr_7km2xp9qa4ls>',
      },
    ],
    people: [{ userId: 'usr_7km2xp9qa4ls', displayName, removed: false }],
  });
}

const readDirectory = vi.fn<() => Promise<Response>>();

beforeEach(() => {
  setBrowserBrainId(PASSAGE_BRAIN_ID);
  setCommentsAvailable(true);
  readDirectory.mockImplementation(async () => directory());
  const fetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, location.origin);
    if (url.pathname === '/v1/local/comments/mention-candidates') return readDirectory();
    return fetch(input, init);
  });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  __resetMentionDirectoryForTests();
  __resetCommentsAvailabilityForTests();
  setBrowserBrainId(null);
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.mocked(revealPassage).mockClear();
  readDirectory.mockReset();
  vi.restoreAllMocks();
});

function renderCard(placement: 'composer' | 'message' = 'composer', data = passage) {
  const props = placement === 'composer' ? { placement, onRemove: vi.fn() } : { placement };
  renderWithI18n(<PassageCard passage={data} testId="passage" {...props} />);
}

describe('person mentions in Ask AI passage cards', () => {
  test.each(['composer', 'message'] as const)(
    '%s shows names without changing the attachment or navigation anchor',
    async (placement) => {
      const view = new EditorView({ doc: `Before\n${markdown}\nAfter`, parent: document.body });
      onTestFinished(() => {
        unregisterFullPageCmView(documentPath, view);
        view.destroy();
        __resetScrollRestoreCoordination();
      });
      registerFullPageCmView(documentPath, view, 'sourceEditor', fullPageCmCommands);
      renderCard(placement);
      await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
      expect(screen.getByText('hi')).toBeVisible();
      expect(view.state.selection.main.empty).toBe(true);
      await page.getByRole('button', { name: 'Go to the passage in testing' }).click();
      const { from, to } = view.state.selection.main;
      expect(view.state.sliceDoc(from, to)).toBe(markdown);
      expect(revealPassage).toHaveBeenCalledWith({
        documentPath,
        selection: { kind: 'anchor', markdown },
        text: markdown,
      });
      expect(passage.data).toBe(markdown);
      expect(passage.source.selection).toEqual({ kind: 'anchor', markdown });
    },
  );

  test('leaves code and escaped tokens literal without loading the directory', () => {
    renderCard('composer', { ...passage, data: '`<@usr_7km2xp9qa4ls>` and \\<@usr_unknown12345>' });
    expect(screen.getByText('<@usr_7km2xp9qa4ls> and <@usr_unknown12345>')).toBeVisible();
    expect(queryClient.isFetching()).toBe(0);
    expect(readDirectory).not.toHaveBeenCalled();
  });

  test('shows Unknown when the directory is unavailable', async () => {
    readDirectory.mockImplementation(async () => Response.json({}, { status: 500 }));
    renderCard();
    await expect
      .element(page.getByText('Review Unknown user and Unknown user', { exact: true }))
      .toBeVisible();
    expect(readDirectory).toHaveBeenCalled();
    expect(screen.queryByText(markdown)).toBeNull();
  });

  test('shows a placeholder until the project directory becomes available', async () => {
    __resetCommentsAvailabilityForTests();
    renderCard();
    expect(screen.getByText('Review … and …')).toBeVisible();
    expect(queryClient.isFetching()).toBe(0);
    expect(readDirectory).not.toHaveBeenCalled();
    act(() => setCommentsAvailable(true));
    await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
  });

  test('shows a placeholder while the member list is first read', async () => {
    const started = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    readDirectory.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    renderCard();
    await started.promise;
    try {
      expect(screen.getByText('Review … and …')).toBeVisible();
    } finally {
      await act(async () => response.resolve(directory()));
    }
    await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
  });

  test('refreshes names when returning to the app', async () => {
    onTestFinished(() => focusManager.setEventListener(() => () => {}));
    routeQueryFocusToReturns(focusManager);
    renderCard();
    await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
    readDirectory.mockImplementation(async () => directory('Alexandra'));
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
    act(() => window.dispatchEvent(new Event('focus')));
    await expect
      .element(page.getByText('Review Alexandra and Unknown user', { exact: true }))
      .toBeVisible();
  });

  test('resolves people again when the project changes', async () => {
    renderCard();
    await expect.element(page.getByText(preview, { exact: true })).toBeVisible();
    readDirectory.mockImplementation(async () => directory('Jordan'));
    act(() => setBrowserBrainId(OTHER_BRAIN_ID));
    await expect
      .element(page.getByText('Review Jordan and Unknown user', { exact: true }))
      .toBeVisible();
  });
});
