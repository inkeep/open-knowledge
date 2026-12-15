import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { PersonAvatar } from './PersonAvatar';

const PICTURE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

afterEach(cleanup);

function shownPicture(container: HTMLElement): HTMLImageElement | null {
  return container.querySelector('img');
}

describe('a person avatar', () => {
  test('shows the picture without sending a referrer, in place of the initial', async () => {
    const { container } = render(
      <PersonAvatar seed="ada@example.test" name="Ada Lovelace" image={PICTURE} />,
    );

    await waitFor(() => expect(shownPicture(container)).not.toBeNull());
    expect(shownPicture(container)?.getAttribute('src')).toBe(PICTURE);
    expect(shownPicture(container)?.referrerPolicy).toBe('no-referrer');
    expect(screen.queryByText('A')).toBeNull();
  });

  test('shows the initial when the person has no picture', () => {
    const { container } = render(
      <PersonAvatar seed="ada@example.test" name="Ada Lovelace" image={null} />,
    );

    expect(screen.getByText('A')).toBeTruthy();
    expect(shownPicture(container)).toBeNull();
  });

  test('keeps the initial when the picture fails to load', async () => {
    const broken = 'data:image/png;base64,bm90IGEgcGljdHVyZQ==';
    await new Promise<void>((resolve, reject) => {
      const probe = new Image();
      probe.onerror = () => resolve();
      probe.onload = () => reject(new Error('the broken picture loaded'));
      probe.src = broken;
    });

    const { container } = render(
      <PersonAvatar seed="ada@example.test" name="Ada Lovelace" image={broken} />,
    );
    await new Promise<void>((resolve) => {
      const probe = new Image();
      probe.onerror = () => resolve();
      probe.src = broken;
    });

    expect(screen.getByText('A')).toBeTruthy();
    expect(shownPicture(container)).toBeNull();
  });
});
