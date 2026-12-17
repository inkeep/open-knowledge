import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';
import { DiffPresentationBody } from './DiffPresentationBody';
import { Button } from './ui/button';

vi.mock('./RenderedDiffView', () => ({ RenderedDiffView: () => null }));
const sourceLoad = vi.hoisted(() => Promise.withResolvers());
vi.mock('./ActivityPanelDiffView', () => sourceLoad.promise);

afterEach(cleanup);

test('a rejected Source import has local reload recovery while surrounding controls remain usable', async () => {
  const diff = prepareSourceDiff('before\n', 'after\n');
  if (!diff) throw new Error('Unexpected fixture ceiling');
  const close = vi.fn();
  render(
    <>
      <Button onClick={close}>Close comparison</Button>
      <DiffPresentationBody
        body={{ status: 'source', diff }}
        documentPath="note.md"
        fallbackReason={null}
        retryReason={null}
        retry={() => {}}
      />
    </>,
  );
  const status = screen.getByRole('status');
  const announcements: string[] = [];
  const observer = new MutationObserver(() => announcements.push(status.textContent ?? ''));
  observer.observe(status, { childList: true, subtree: true });
  expect(status.textContent).toBe('Loading diff');
  await act(async () =>
    sourceLoad.resolve({
      get ActivityPanelDiffView() {
        throw new TypeError(
          'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/ActivityPanelDiffView-missing.js',
        );
      },
    }),
  );
  await waitFor(() =>
    expect(screen.getByRole('alert').textContent).toContain("Couldn't load part of the app"),
  );
  observer.disconnect();
  expect(screen.getByRole('status')).toBe(status);
  expect(
    announcements.some(
      (message) => message.includes('ready') || message.includes('Showing source.'),
    ),
  ).toBe(false);
  expect(status.textContent).toBe('');
  const originalLocation = window.location;
  const reload = vi.fn();
  Object.defineProperty(window, 'location', { configurable: true, value: { reload } });
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledOnce();
  } finally {
    Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  }
  fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
  expect(close).toHaveBeenCalledOnce();
});

test('the polite status survives loading and fallback transitions and transient failures expose retry', async () => {
  const retry = vi.fn();
  const { rerender } = render(
    <DiffPresentationBody
      body={{ status: 'idle' }}
      documentPath="note.md"
      fallbackReason={null}
      retryReason={null}
      retry={retry}
    />,
  );
  const status = screen.getByRole('status');
  expect(status.textContent).toBe('');
  rerender(
    <DiffPresentationBody
      body={{ status: 'loading' }}
      documentPath="note.md"
      fallbackReason={null}
      retryReason={null}
      retry={retry}
    />,
  );
  expect(screen.getByRole('status')).toBe(status);
  await waitFor(() => expect(status.textContent).toBe('Loading diff'));
  const body = {
    status: 'raw' as const,
    before: 'before',
    after: 'after',
    nearFirstChange: false,
    truncated: false,
  };
  rerender(
    <DiffPresentationBody
      body={body}
      documentPath="note.md"
      fallbackReason="budget"
      retryReason="budget"
      retry={retry}
    />,
  );
  expect(screen.getByRole('status')).toBe(status);
  await waitFor(() => expect(status.textContent).toContain('Comparison timed out.'));
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(retry).toHaveBeenCalledOnce();
  rerender(
    <DiffPresentationBody
      body={body}
      documentPath="note.md"
      fallbackReason="ceiling"
      retryReason={null}
      retry={retry}
    />,
  );
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});
