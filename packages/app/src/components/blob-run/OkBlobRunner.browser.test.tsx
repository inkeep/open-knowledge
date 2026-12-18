import { cleanup, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { withAppStylesheet } from '../../../tests/foundation/theme-cases.test-helper';
import { OBSTACLE_POOL_SIZE, OkBlobRunner } from './OkBlobRunner';
import { gapSecondsAt, PLAYER_X } from './ok-blob-runner-logic';

withAppStylesheet();

function root() {
  const node = document.querySelector('[data-slot="ok-blob-runner"]');
  if (!node) throw new Error('runner not rendered');
  return node;
}

function track() {
  const node = document.querySelector<HTMLElement>('[data-slot="ok-blob-runner-track"]');
  if (!node) throw new Error('track not rendered');
  return node;
}

function hint() {
  const node = document.querySelector('[data-slot="ok-blob-runner-hint"]');
  if (!node) throw new Error('hint not rendered');
  return node.textContent?.replace(/\s+/g, ' ').trim();
}

async function pressBand(fraction: number) {
  const area = track();
  await Promise.allSettled(
    root()
      .getAnimations()
      .map((animation) => animation.finished),
  );
  const { left, top, width, height } = area.getBoundingClientRect();
  let held = true;
  const release = async () => {
    if (held) await userEvent.pointer({ keys: '[/MouseLeft]' });
    held = false;
  };
  onTestFinished(release);
  await userEvent.pointer({
    keys: '[MouseLeft>]',
    coords: { x: left + width / 2, y: top + height * fraction },
  });
  return release;
}

const FRAME_MS = 16;

function controlRunnerClock() {
  vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame', 'performance'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let framesLeft = Math.floor((gapSecondsAt(0) * 1000) / FRAME_MS);
  return function framesUntil(reached: () => boolean) {
    while (!reached()) {
      if (framesLeft === 0) throw new Error('the runner left its obstacle-free opening first');
      framesLeft -= 1;
      vi.advanceTimersByTime(FRAME_MS);
    }
  };
}

async function reduceMotion() {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

describe('OkBlobRunner', () => {
  afterEach(() => {
    cleanup();
    localStorage.removeItem('ok-blob-runner-best');
  });

  test('starts asleep, exactly as the static mascot it replaces', async () => {
    renderWithI18n(<OkBlobRunner />);

    expect(document.querySelectorAll('.ok-blob-sleeping-eye')).toHaveLength(2);
    expect(hint()).toBe('Press Space or tap the blob to start');
  });

  test('the play area is decorative and hidden from assistive tech', async () => {
    renderWithI18n(<OkBlobRunner />);

    expect(root().getAttribute('aria-hidden')).toBe('true');
  });

  test('poking the play area wakes the blob and starts a run', async () => {
    renderWithI18n(<OkBlobRunner />);

    const releaseTap = await pressBand(0.1);
    await releaseTap();

    expect(root().querySelector('.ok-blob-sleeping-eye')).toBeNull();
    expect(hint()).toBe('Space to jump · ↓ to duck');
  });

  test.each([
    { where: 'on', fraction: 0.9 },
    { where: 'outside', fraction: 1.2 },
  ])(
    'ducks on a low press and resumes hopping after release $where the track',
    async ({ where, fraction }) => {
      const framesUntil = controlRunnerClock();
      renderWithI18n(<OkBlobRunner />);

      const releaseTap = await pressBand(0.1);
      await releaseTap();

      const player = root().querySelector('[data-slot="ok-blob-runner-player"]');
      if (!player) throw new Error('no runner player');
      const scaleY = () => new DOMMatrixReadOnly(getComputedStyle(player).transform).m22;

      const releaseDuck = await pressBand(0.9);
      framesUntil(() => scaleY() === 0.5);

      const area = track();
      const { left, top, width, height, bottom } = area.getBoundingClientRect();
      let releasedAt: string | undefined;
      area.addEventListener('pointerup', (event) => {
        releasedAt = event.clientY > bottom ? 'outside' : 'on';
      });
      await userEvent.pointer({ coords: { x: left + width / 2, y: top + height * fraction } });
      await releaseDuck();

      expect(releasedAt).toBe(where);
      framesUntil(() => scaleY() > 1);
      expect(hint()).toBe('Space to jump · ↓ to duck');
    },
  );

  test('autoStart begins a run without any input', async () => {
    renderWithI18n(<OkBlobRunner autoStart />);

    await waitFor(() => expect(hint()).toBe('Space to jump · ↓ to duck'));
  });

  test('anchors the score to the player physically, not logically', async () => {
    renderWithI18n(<OkBlobRunner />);

    const score = document.querySelector<HTMLElement>('[data-slot="ok-blob-runner-score"]');
    if (!score) throw new Error('score not rendered');
    expect(getComputedStyle(score).position).toBe('absolute');
    expect(score.style.left).toBe(`${PLAYER_X}px`);
  });

  test('keeps the anchor with a stored best, which adds a second span', async () => {
    localStorage.setItem('ok-blob-runner-best', '421');
    renderWithI18n(<OkBlobRunner />);

    const score = document.querySelector<HTMLElement>('[data-slot="ok-blob-runner-score"]');
    if (!score) throw new Error('score not rendered');
    expect(score.querySelectorAll('span')).toHaveLength(2);
    expect(score.textContent).toContain('0421');
    expect(score.style.left).toBe(`${PLAYER_X}px`);
  });

  test('renders the full obstacle pool up front so no obstacle can go unpainted', async () => {
    renderWithI18n(<OkBlobRunner />);

    const pool = root().querySelectorAll('[data-slot="ok-blob-runner-obstacle"]');
    expect(pool).toHaveLength(OBSTACLE_POOL_SIZE);
  });

  test('reduced motion never starts a run, even on the reveal path', async () => {
    await reduceMotion();

    renderWithI18n(<OkBlobRunner autoStart />);

    expect(document.querySelector('[data-slot="ok-blob-runner-track"]')).toBeNull();
    expect(document.querySelectorAll('.ok-blob-sleeping-eye')).toHaveLength(2);
  });

  test('reduced motion gets the static mascot and no game at all', async () => {
    await reduceMotion();

    renderWithI18n(<OkBlobRunner />);

    expect(document.querySelectorAll('.ok-blob-sleeping-eye')).toHaveLength(2);
    expect(document.querySelector('[data-slot="ok-blob-runner"]')).toBeNull();
    expect(document.querySelector('[data-slot="ok-blob-runner-hint"]')).toBeNull();
  });
});
