import { expect, onTestFinished, test } from 'vitest';
import {
  publishAccountSettings,
  watchAccountSettingsPublications,
} from './account-settings-publications';

test('publishes a settings change to the other browser listeners', async () => {
  const channel = new BroadcastChannel('ok-account-settings-v2');
  onTestFinished(() => channel.close());
  const received = Promise.withResolvers<unknown>();
  channel.onmessage = (event: MessageEvent<unknown>) => received.resolve(event.data);

  publishAccountSettings();

  expect(await received.promise).toEqual({ changed: true });
});

test('a listener receives publications until it stops watching', async () => {
  let publications = 0;
  const first = Promise.withResolvers<void>();
  const stop = watchAccountSettingsPublications(() => {
    publications += 1;
    first.resolve();
  });
  onTestFinished(stop);

  publishAccountSettings();
  await first.promise;
  expect(publications).toBe(1);
  stop();

  const next = Promise.withResolvers<void>();
  onTestFinished(watchAccountSettingsPublications(next.resolve));
  publishAccountSettings();
  await next.promise;
  expect(publications).toBe(1);
});
