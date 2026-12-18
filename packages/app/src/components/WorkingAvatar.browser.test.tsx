import { screen } from '@testing-library/react';
import { describe, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';
import { WorkingAvatar } from './WorkingAvatar';
import {
  FALLBACK_SKIN_PATH,
  FALLBACK_STROKE_WIDTH,
  MORPH_CYCLE_SECONDS,
  POSE_SEQUENCE,
} from './working-avatar-shapes';

async function setMotion(value: 'reduce' | 'no-preference') {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value }],
  });
  expect(matchMedia(`(prefers-reduced-motion: ${value})`).matches).toBe(true);
}

function sampleEachFrameFor(seconds: number, read: () => string | null) {
  return new Promise<(string | null)[]>((resolve) => {
    const samples: (string | null)[] = [];
    const start = performance.now();
    const sample = (now: number) => {
      samples.push(read());
      if (now - start >= seconds * 1000) resolve(samples);
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
}

function renderAvatar(status = 'Sharpening a sentence') {
  return render(<WorkingAvatar status={status} testId="working" />);
}

describe('WorkingAvatar', () => {
  test('shows the status text it was handed', () => {
    renderAvatar();
    expect(screen.getByText('Sharpening a sentence')).toBeVisible();
  });

  test('renders the mascot with a face', () => {
    const { container } = renderAvatar();
    const eyes = [...container.querySelectorAll('svg ellipse')];
    expect(eyes).toHaveLength(2);
    for (const eye of eyes) expect(eye.getBoundingClientRect().width).toBeGreaterThan(0);
  });

  test('remounts the status line when the text changes so the swap animates', async () => {
    await setMotion('no-preference');
    const { rerender } = renderAvatar('Reading…');
    const first = screen.getByText('Reading…');
    rerender(<WorkingAvatar status="Drafting…" testId="working" />);
    const second = screen.getByText('Drafting…');

    expect(first.isConnected).toBe(false);
    expect(second.parentElement?.getAnimations()).toEqual(
      expect.arrayContaining([expect.any(CSSAnimation)]),
    );
  });

  test('remounts the status line when only its detail changes, so a new command animates in', async () => {
    await setMotion('no-preference');
    const { rerender } = render(
      <WorkingAvatar status="bash" detail="pnpm build" testId="working" />,
    );
    const first = screen.getByText('pnpm build');
    rerender(<WorkingAvatar status="bash" detail="pnpm test" testId="working" />);
    const second = screen.getByText('pnpm test');

    expect(first.isConnected).toBe(false);
    expect(second.parentElement?.getAnimations()).toEqual(
      expect.arrayContaining([expect.any(CSSAnimation)]),
    );
  });

  test('keeps the swap fade and the shimmer on separate elements', async () => {
    await setMotion('no-preference');
    renderAvatar('Reading…');
    const text = screen.getByText('Reading…');
    const swap = text.parentElement;
    if (swap === null) throw new Error('Expected a wrapper for the status swap');

    const fade = getComputedStyle(swap).animationName;
    const shimmer = getComputedStyle(text).animationName;
    expect(fade).not.toBe('none');
    expect(shimmer).not.toBe('none');
    expect(shimmer).not.toBe(fade);
    expect(getComputedStyle(text).backgroundClip).toBe('text');
  });

  test('the mascot is hidden from assistive tech — the status text carries it', () => {
    const { container } = renderAvatar();
    expect(container.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
    expect(screen.getByText('Sharpening a sentence').getAttribute('aria-hidden')).toBeNull();
  });

  test('announces the working state to screen readers', () => {
    renderAvatar('Thinking…');
    const region = screen.getByRole('status');
    expect(region.getAttribute('aria-live')).toBe('polite');
    expect(region.textContent).toBe('The agent is working');
    expect(region.getBoundingClientRect().width).toBeLessThanOrEqual(1);
  });

  test('does not announce the rotating line itself', () => {
    renderAvatar('Thinking…');
    expect(screen.getByRole('status').textContent).toBe('The agent is working');
    expect(screen.getByText('Thinking…').closest('[role="status"]')).toBeNull();
  });

  test('reduced motion stops the morph and pins the mascot to its resting pose', async () => {
    await setMotion('no-preference');
    const { container } = renderAvatar('Thinking…');
    const skin = container.querySelector('svg path');
    const eyes = container.querySelector('svg g > g');
    if (skin === null || eyes === null) throw new Error('Expected the mascot skin and eyes');
    await expect.poll(() => skin.getAttribute('d')).not.toBe(FALLBACK_SKIN_PATH);
    await expect.poll(() => eyes.getAttribute('transform')).not.toBeNull();

    await setMotion('reduce');

    await expect.poll(() => eyes.getAttribute('transform')).toBeNull();
    const oneMorphSegment = MORPH_CYCLE_SECONDS / (POSE_SEQUENCE.length - 1);
    const shapes = await sampleEachFrameFor(oneMorphSegment, () => skin.getAttribute('d'));
    expect(shapes.length).toBeGreaterThan(1);
    expect(shapes.filter((shape) => shape !== FALLBACK_SKIN_PATH)).toEqual([]);
    expect(Number(skin.getAttribute('stroke-width'))).toBeCloseTo(FALLBACK_STROKE_WIDTH, 2);
    expect(getComputedStyle(screen.getByText('Thinking…')).animationName).toBe('none');
  });
});
