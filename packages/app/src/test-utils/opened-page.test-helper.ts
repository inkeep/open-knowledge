import { expect, onTestFinished, vi } from 'vitest';
import { cdp } from 'vitest/browser';

export async function expectNewPageAt(
  href: string,
  activate: () => Promise<void>,
  deadline: number,
) {
  const session = cdp();
  const { targetInfo: opener } = await session.send('Target.getTargetInfo');
  const childPages = async () => {
    const { targetInfos } = await session.send('Target.getTargets');
    return targetInfos.filter(
      (target) => target.openerId === opener.targetId && target.type === 'page',
    );
  };
  const existing = new Set((await childPages()).map((target) => target.targetId));
  const opened = async () =>
    (await childPages()).filter((target) => !existing.has(target.targetId));
  onTestFinished(async () => {
    for (const { targetId } of await opened())
      await session.send('Target.closeTarget', { targetId });
  });
  await activate();
  const remaining = deadline - performance.now();
  expect(remaining, 'time remaining to observe the new page').toBeGreaterThan(0);
  const destinations = await vi.waitUntil(
    async () => {
      const urls = (await opened()).map((target) => target.url);
      if (urls.length === 0 || (urls.length === 1 && urls[0] === '')) return;
      return urls;
    },
    { timeout: remaining, message: 'waiting for the newly opened page to navigate' },
  );
  expect(destinations).toEqual([href]);
}
