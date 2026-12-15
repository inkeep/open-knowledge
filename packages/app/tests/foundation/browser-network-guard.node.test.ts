import { type Browser, chromium } from 'playwright';
import { afterAll, beforeAll, expect, onTestFinished, test } from 'vitest';
import { installNetworkGuard, takeBlockedNetworkRequests } from './browser-network-guard.ts';

type GuardCommandContext = Parameters<typeof installNetworkGuard>[0];

let browser: Browser;

beforeAll(async () => {
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser.close();
});

test('a leaked request whose route Playwright already let through is reported to its test without an unhandled rejection', async () => {
  const unhandled: unknown[] = [];
  const recordUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', recordUnhandled);
  onTestFinished(() => {
    process.off('unhandledRejection', recordUnhandled);
  });

  const context = await browser.newContext();
  onTestFinished(() => context.close());
  const sessionId = `network-guard-${crypto.randomUUID()}`;
  const commandContext = { context, sessionId } as unknown as GuardCommandContext;
  await installNetworkGuard(commandContext);

  const page = await context.newPage();
  const leakedUrl = 'http://network-guard-leak.invalid/';
  let pageRouteRan = false;
  const pageHandler = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    pageRouteRan = true;
    await page.unroute(leakedUrl, pageHandler);
    await route.fallback();
  };
  await page.route(leakedUrl, pageHandler);

  await page.goto(leakedUrl).catch(() => undefined);
  await context.unrouteAll({ behavior: 'wait' });
  await new Promise<void>((resolve) => setImmediate(resolve));

  expect(pageRouteRan).toBe(true);
  expect(unhandled).toEqual([]);
  expect(takeBlockedNetworkRequests(commandContext)).toContain(leakedUrl);
});
