import { afterEach, expect, test, vi } from 'vitest';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import { RECREATED, startDeletionScenario } from './stale-delete-recreation.test-helper.ts';
import { agentWriteMdRequest } from './test-harness.ts';

const nativeWriteObservation = vi.hoisted(
  (): {
    current?: {
      directory: string;
      path: string;
      consumed: PromiseWithResolvers<void>;
    };
  } => ({}),
);

vi.mock('../../../server/src/parcel-subscription.ts', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../../server/src/parcel-subscription.ts')>();
  const subscribe = actual.subscribeParcel;
  return {
    ...actual,
    subscribeParcel: (...args: Parameters<typeof subscribe>) => {
      const [parcel, directory, callback, options, platform] = args;
      return subscribe(
        parcel,
        directory,
        (error, events) => {
          const observation = nativeWriteObservation.current;
          const selected =
            observation !== undefined &&
            observation.directory === directory &&
            events.some(
              (event) =>
                event.path === observation.path &&
                (event.type === 'create' || event.type === 'update'),
            );
          const result = callback(error, events);
          if (selected) {
            void Promise.resolve(result).then(
              () => observation.consumed.resolve(),
              (cause: unknown) => observation.consumed.reject(cause),
            );
          }
          return result;
        },
        options,
        platform,
      );
    },
  };
});

const cleanups: Array<() => Promise<void>> = [];
const registerCleanup = (cleanup: () => Promise<void>) => cleanups.push(cleanup);

afterEach(async () => {
  nativeWriteObservation.current = undefined;
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

test('a successful write and index registration keep the current page', async () => {
  const scenario = await startDeletionScenario(registerCleanup);
  const client = await scenario.open();
  const response = await agentWriteMdRequest(scenario.server.baseUrl, {
    documentPath: scenario.documentPath,
    markdown: RECREATED,
    position: 'replace',
    agentId: 'write-control',
  });
  expect(response.status).toBe(200);
  await expect.poll(() => client.ytext.toString()).toBe(RECREATED);
  expect(await scenario.snapshot(client)).toMatchObject({
    disk: RECREATED,
    residentPresent: true,
  });
});
