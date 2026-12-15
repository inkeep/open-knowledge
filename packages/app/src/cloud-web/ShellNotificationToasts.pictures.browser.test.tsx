import { waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { shownNoticeCards } from '@/components/ui/base-toast.test-helper';
import { personCredit } from '@/notifications/notifications-api.test-helper';
import { closeShell, mention, openShellAt } from './shell-notification-toasts.test-helper';

const PICTURE_URL = 'https://localhost/avatars/alex.png';
const PICTURE_BYTES =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

function servePicture(url: string, bytes: string) {
  const BrowserImage = window.Image;
  class ServedImage extends BrowserImage {
    override get src(): string {
      return super.src;
    }
    override set src(value: string) {
      super.src = value === url ? bytes : value;
    }
  }
  vi.stubGlobal('Image', ServedImage);
}

afterEach(closeShell);

test('a new notification toast shows the picture of the person who acted, without a referrer', async () => {
  servePicture(PICTURE_URL, PICTURE_BYTES);
  const shell = await openShellAt('/acme');

  await shell.poll(
    mention('kim', {
      actor: personCredit({
        userId: 'user_alex_000000000000000000000',
        name: 'Alex',
        image: PICTURE_URL,
      }),
    }),
  );

  const picture = await waitFor(() => {
    const shown = shownNoticeCards()[0]?.querySelector<HTMLImageElement>(
      '[data-slot="notice-icon"] img',
    );
    if (shown == null) throw new Error('no picture in the toast yet');
    return shown;
  });
  expect(picture.getAttribute('src')).toBe(PICTURE_URL);
  expect(picture.referrerPolicy).toBe('no-referrer');
});
