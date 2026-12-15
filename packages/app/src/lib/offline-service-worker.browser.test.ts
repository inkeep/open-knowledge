import { expect, test, vi } from 'vitest';
import { registerOfflineServiceWorker } from './offline-service-worker';

test('keeps cleared resource URLs in the warm message when the worker becomes ready', async ({
  onTestFinished,
  signal,
}) => {
  const originalUrl = location.href;
  const originalState = history.state;
  const id = crypto.randomUUID();
  const retainedUrl = new URL(`/favicon.svg?retained=${id}`, location.origin).href;
  const controlUrl = new URL(`/favicon.svg?control=${id}`, location.origin).href;
  const retainedTiming = Promise.withResolvers<PerformanceEntry>();
  const controlTiming = Promise.withResolvers<PerformanceEntry>();
  const readyRequested = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<ServiceWorkerRegistration>();
  const warmMessage = Promise.withResolvers<unknown>();
  const registration = {
    active: { postMessage: (message: unknown) => warmMessage.resolve(structuredClone(message)) },
  } as ServiceWorkerRegistration;
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      if (entry.name === retainedUrl) retainedTiming.resolve(entry);
      if (entry.name === controlUrl) controlTiming.resolve(entry);
    }
  });

  onTestFinished(() => {
    observer.disconnect();
    performance.clearResourceTimings();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    history.replaceState(originalState, '', originalUrl);
  });
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.spyOn(navigator.serviceWorker, 'register').mockResolvedValue(registration);
  vi.spyOn(navigator.serviceWorker, 'ready', 'get').mockImplementation(() => {
    readyRequested.resolve();
    return ready.promise;
  });
  history.replaceState(null, '', '/p/offline-retention/');

  registerOfflineServiceWorker();
  await readyRequested.promise;
  signal.throwIfAborted();
  observer.observe({ type: 'resource' });

  const retainedResponse = await fetch(retainedUrl, { signal });
  expect(retainedResponse.ok).toBe(true);
  await retainedResponse.arrayBuffer();
  expect(await retainedTiming.promise).toBeInstanceOf(PerformanceResourceTiming);
  signal.throwIfAborted();
  expect(performance.getEntriesByName(retainedUrl, 'resource')).toHaveLength(1);

  performance.clearResourceTimings();
  expect(performance.getEntriesByName(retainedUrl, 'resource')).toHaveLength(0);

  const controlResponse = await fetch(controlUrl, { signal });
  expect(controlResponse.ok).toBe(true);
  await controlResponse.arrayBuffer();
  expect(await controlTiming.promise).toBeInstanceOf(PerformanceResourceTiming);
  signal.throwIfAborted();
  expect(performance.getEntriesByName(controlUrl, 'resource')).toHaveLength(1);

  ready.resolve(registration);
  const message = await warmMessage.promise;
  signal.throwIfAborted();
  expect(message).toEqual(
    expect.objectContaining({
      type: 'warm',
      shell: '/p/offline-retention/',
      urls: expect.arrayContaining([controlUrl]),
    }),
  );
  expect(
    message,
    `Warm payload must retain the cleared URL ${retainedUrl}: ${JSON.stringify(message)}`,
  ).toEqual(expect.objectContaining({ urls: expect.arrayContaining([retainedUrl]) }));
});
