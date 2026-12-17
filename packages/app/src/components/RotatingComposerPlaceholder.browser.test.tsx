import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, page } from 'vitest/browser';
import { SUGGESTION_FADE_MS, SUGGESTION_HOLD_MS } from '@/hooks/use-rotating-suggestion';
import { withAppStylesheet } from '../../tests/foundation/theme-cases.test-helper';
import { RotatingComposerPlaceholder } from './RotatingComposerPlaceholder';

const PHRASES = ['Message Claude', 'Type @ to mention a page'] as const;

withAppStylesheet();

function phraseOf(node: HTMLElement): string | null {
  return (
    node.querySelector('[data-rotating-placeholder]')?.getAttribute('data-rotating-placeholder') ??
    null
  );
}

function placeholderText(overlay: HTMLElement): HTMLElement {
  return overlay.querySelector<HTMLElement>('[data-rotating-placeholder]') ?? expect.unreachable();
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('RotatingComposerPlaceholder', () => {
  test('shows the first phrase and stays hidden from assistive tech', () => {
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);

    const node = screen.getByTestId('ph');
    expect(phraseOf(node)).toBe('Message Claude');
    expect(node.getAttribute('aria-hidden')).toBe('true');
  });

  test('renders nothing when there are no phrases', () => {
    render(<RotatingComposerPlaceholder phrases={[]} rotating testId="ph" />);

    expect(screen.queryByTestId('ph')).toBeNull();
  });

  test('advances to the next phrase while rotating', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);

    act(() => {
      vi.advanceTimersByTime(SUGGESTION_HOLD_MS);
    });
    act(() => {
      vi.advanceTimersByTime(SUGGESTION_FADE_MS);
    });

    expect(phraseOf(screen.getByTestId('ph'))).toBe('Type @ to mention a page');
  });

  test('holds the single phrase when rotating is off', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating={false} testId="ph" />);

    act(() => {
      vi.advanceTimersByTime((SUGGESTION_HOLD_MS + SUGGESTION_FADE_MS) * 3);
    });

    expect(phraseOf(screen.getByTestId('ph'))).toBe('Message Claude');
  });

  test('crossfades under reduced motion rather than blanking between phrases', async () => {
    onTestFinished(async () => {
      await cdp().send('Emulation.setEmulatedMedia', { features: [] });
    });
    await cdp().send('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
    });
    expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);
    const overlay = screen.getByTestId('ph');
    expect(getComputedStyle(overlay).transitionProperty).toBe('opacity');
    expect(Number.parseFloat(getComputedStyle(overlay).transitionDuration)).toBeGreaterThan(0);

    act(() => {
      vi.advanceTimersByTime(SUGGESTION_HOLD_MS);
    });
    expect(phraseOf(overlay)).toBe('Message Claude');
    act(() => {
      vi.advanceTimersByTime(SUGGESTION_FADE_MS);
    });
    expect(phraseOf(overlay)).toBe('Type @ to mention a page');
  });

  test('ellipsizes a phrase wider than the composer', () => {
    render(
      <div style={{ position: 'relative', width: 48, height: 32 }}>
        <RotatingComposerPlaceholder phrases={PHRASES} rotating={false} testId="ph" />
      </div>,
    );

    const overlay = screen.getByTestId('ph');
    const phrase = placeholderText(overlay);
    expect(phrase.scrollWidth).toBeGreaterThan(phrase.clientWidth);
    expect(phrase.clientWidth).toBe(48);
    expect(getComputedStyle(phrase).textOverflow).toBe('ellipsis');
    expect(getComputedStyle(phrase).overflowX).toBe('hidden');
  });

  test('restarts at the first phrase when the phrase list changes length', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);

    act(() => {
      vi.advanceTimersByTime(SUGGESTION_HOLD_MS);
    });
    act(() => {
      vi.advanceTimersByTime(SUGGESTION_FADE_MS);
    });
    expect(phraseOf(screen.getByTestId('ph'))).toBe('Type @ to mention a page');

    view.rerender(
      <RotatingComposerPlaceholder
        phrases={[...PHRASES, 'Type / for commands']}
        rotating
        testId="ph"
      />,
    );

    expect(phraseOf(screen.getByTestId('ph'))).toBe('Message Claude');
  });

  test('keeps the painted phrase out of the DOM text', () => {
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);

    const node = screen.getByTestId('ph');
    expect(node.textContent).toBe('');
    expect(getComputedStyle(placeholderText(node), '::before').content).toBe('"Message Claude"');
  });

  test('paints the phrase from its attribute and lets clicks reach the input', async () => {
    render(
      <div style={{ position: 'relative', width: 240 }}>
        <input aria-label="Message" style={{ width: '100%', height: 32 }} />
        <RotatingComposerPlaceholder phrases={PHRASES} rotating={false} testId="ph" />
      </div>,
    );

    const node = screen.getByTestId('ph');
    const input = screen.getByRole('textbox', { name: 'Message' });
    const { x, y, width, height } = node.getBoundingClientRect();
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
    expect(document.elementFromPoint(x + width / 2, y + height / 2)).toBe(input);
    expect(getComputedStyle(placeholderText(node), '::before').content).toBe('"Message Claude"');

    await page.getByRole('textbox', { name: 'Message' }).click();
    expect(document.activeElement).toBe(input);
  });

  test('pins the line-height to the composer so text origins align', () => {
    render(<RotatingComposerPlaceholder phrases={PHRASES} rotating testId="ph" />);

    const style = getComputedStyle(screen.getByTestId('ph'));
    expect(Number.parseFloat(style.lineHeight)).toBeCloseTo(
      1.5 * Number.parseFloat(style.fontSize),
    );
  });

  test('merges the caller className onto the overlay', () => {
    render(
      <RotatingComposerPlaceholder
        phrases={PHRASES}
        rotating
        className="px-2.5 pt-2"
        testId="ph"
      />,
    );

    const style = getComputedStyle(screen.getByTestId('ph'));
    expect(style.paddingInlineStart).toBe('10px');
    expect(style.paddingTop).toBe('8px');
  });
});
