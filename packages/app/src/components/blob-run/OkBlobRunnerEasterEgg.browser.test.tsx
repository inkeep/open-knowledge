import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { OkBlobRunnerEasterEgg } from './OkBlobRunnerEasterEgg';

const resting = () => document.querySelector('[data-slot="ok-blob-runner-easter-egg"]');
const game = () => document.querySelector('[data-slot="ok-blob-runner"]');

async function clickMascot() {
  const mascot = resting();
  if (mascot === null) throw new Error('Resting mascot is missing');
  await userEvent.click(mascot);
}

afterEach(async () => {
  await document.activeViewTransition?.finished;
  cleanup();
});

describe('OkBlobRunnerEasterEgg', () => {
  test('shows only the resting mascot, with no track, score, or hint', () => {
    renderWithI18n(<OkBlobRunnerEasterEgg />);

    expect(resting()?.querySelector('svg')?.textContent).toContain('z');
    expect(game()).toBeNull();
    expect(document.querySelector('[data-slot="ok-blob-runner-hint"]')).toBeNull();
  });

  test('ArrowUp wakes it', async () => {
    renderWithI18n(<OkBlobRunnerEasterEgg />);

    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(game).not.toBeNull();
  });

  test('clicking the mascot wakes it', async () => {
    renderWithI18n(<OkBlobRunnerEasterEgg />);

    await clickMascot();
    await expect.poll(game).not.toBeNull();
  });

  test('Space wakes it when nothing owns the keyboard', async () => {
    renderWithI18n(<OkBlobRunnerEasterEgg />);

    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard(' ');
    await expect.poll(game).not.toBeNull();
  });

  test('Space activates the focused button without waking the mascot', async () => {
    const retry = vi.fn();
    renderWithI18n(
      <div>
        <button type="button" onClick={retry}>
          Try again
        </button>
        <OkBlobRunnerEasterEgg />
      </div>,
    );

    const button = screen.getByRole('button', { name: 'Try again' });
    button.focus();
    expect(document.activeElement).toBe(button);

    await userEvent.keyboard(' ');
    expect(retry).toHaveBeenCalledOnce();
    expect(game()).toBeNull();

    await userEvent.keyboard('{ArrowUp}');
    await expect.poll(game).not.toBeNull();
  });
});

describe('keyboard={false} (crash screens)', () => {
  test('ArrowUp and Space are both ignored', async () => {
    renderWithI18n(<OkBlobRunnerEasterEgg keyboard={false} />);

    const prevented: boolean[] = [];
    const record = (event: KeyboardEvent) => prevented.push(event.defaultPrevented);
    window.addEventListener('keydown', record);
    try {
      await userEvent.keyboard('{ArrowUp} ');
      expect(prevented).toEqual([false, false]);
      expect(game()).toBeNull();
    } finally {
      window.removeEventListener('keydown', record);
    }
  });

  test('but clicking the mascot still opens it', async () => {
    renderWithI18n(<OkBlobRunnerEasterEgg keyboard={false} />);

    await clickMascot();
    await expect.poll(game).not.toBeNull();
  });
});
