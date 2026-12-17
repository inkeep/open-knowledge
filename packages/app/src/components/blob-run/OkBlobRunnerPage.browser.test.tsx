import { act, screen } from '@testing-library/react';
import { describe, expect, test, vi } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { OkBlobRunnerPage } from './OkBlobRunnerPage';

describe('OkBlobRunnerPage', () => {
  test('takes focus on mount', () => {
    const { container } = renderWithI18n(<OkBlobRunnerPage />);
    expect(document.activeElement).toBe(container.firstElementChild);
    expect(document.activeElement).toContainElement(
      screen.getByRole('heading', { name: 'Blob Run' }),
    );
  });

  test('does not auto-start by default, and does when asked', ({ onTestFinished }) => {
    expect(window.matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(false);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });

    const startPrompt = /or tap the blob to start/;
    const { unmount } = renderWithI18n(<OkBlobRunnerPage />);
    expect(screen.getByText(startPrompt)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByText(startPrompt)).toBeInTheDocument();
    unmount();

    renderWithI18n(<OkBlobRunnerPage autoStart />);
    expect(screen.getByText(startPrompt)).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(300));
    expect(screen.queryByText(startPrompt)).toBeNull();
    expect(screen.getByText(/^to jump ·/)).toBeInTheDocument();
  });
});
