import { CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY } from '@inkeep/openknowledge-core/bug-report-consent';
import { afterEach, expect, test, vi } from 'vitest';
import { type BugReportCapture, createBugReportController } from './bug-report-capture';

function pageOfWidth(width: number): Promise<Blob | null> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = 3;
  const context = canvas.getContext('2d');
  if (context === null) return Promise.resolve(null);
  context.fillStyle = '#3366ff';
  context.fillRect(0, 0, width, 3);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

afterEach(() => {
  Reflect.deleteProperty(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY);
});

test('a Cloud page capture that lands after its report closed never reaches the next report', async () => {
  const captures: PromiseWithResolvers<Blob | null>[] = [];
  Reflect.set(window, CLOUD_DIAGNOSTICS_BRIDGE_PROPERTY, {
    snapshot: () => ({ route: '/project', events: [], console: [] }),
    capture: () => {
      const pending = Promise.withResolvers<Blob | null>();
      captures.push(pending);
      return pending.promise;
    },
  });
  const shown: (BugReportCapture | null)[] = [];
  const controller = createBugReportController((capture) => shown.push(capture));
  const until = { timeout: 15_000 };

  controller.start({ launcherBorne: true });
  await vi.waitFor(
    () => expect(shown).toEqual([{ screenshot: null, pointerMarked: false }]),
    until,
  );
  controller.close();
  controller.start({ launcherBorne: true });
  await vi.waitFor(
    () =>
      expect(shown).toEqual([
        { screenshot: null, pointerMarked: false },
        null,
        { screenshot: null, pointerMarked: false },
      ]),
    until,
  );
  expect(captures, 'each report started its own page capture').toHaveLength(2);

  const [first, second] = captures as [
    PromiseWithResolvers<Blob | null>,
    PromiseWithResolvers<Blob | null>,
  ];
  first.resolve(await pageOfWidth(5));
  second.resolve(await pageOfWidth(7));

  await vi.waitFor(() => expect(shown.at(-1)?.screenshot?.width).toBe(7), until);
  expect(shown.map((capture) => capture?.screenshot?.width ?? null)).toEqual([null, null, null, 7]);
  controller.close();
});
