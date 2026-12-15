import { screen, waitFor } from '@testing-library/react';
import { afterEach, expect, onTestFinished, test } from 'vitest';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { resetPageAccountForTests } from '@/lib/page-account';
import { requestArrivalFocus } from './brain-switch';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';

afterEach(() => {
  cleanupCloudWeb();
  resetPageAccountForTests();
});

test('the account page keeps its focused heading when the first session read answers', async () => {
  const path = '/~/account';
  const options = { name: 'Appearance and editing', level: 1 };
  let session!: ReturnType<SettingsApiFake['hold']>;
  requestArrivalFocus(path);
  const { shownAt } = renderCloudWebAt(path, {}, undefined, (fake) => {
    session = fake.hold('me.get');
    onTestFinished(session.release);
  });
  await session.reached;
  await shownAt(path);
  const heading = await screen.findByRole('heading', options);
  await waitFor(() => expect(heading).toHaveFocus());

  session.release();
  await screen.findByText('Follows your account.');
  expect(heading.isConnected).toBe(true);
  expect(screen.getByRole('heading', options)).toBe(heading);
  expect(heading).toHaveFocus();
});
