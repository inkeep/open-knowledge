import { Buffer } from 'node:buffer';
import type { Page, Route } from 'playwright';
import type { BrowserCommand } from 'vitest/node';
import { isLoopbackHostname } from '../../../../test-support/no-net-connect-loopback.ts';

export interface PathBytes {
  readonly pathname: string;
  readonly origin?: string;
  readonly contentType: string;
  readonly body: string | { readonly base64: string };
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
}

type PathResponses = [PathBytes, ...PathBytes[]];

declare module 'vitest/browser' {
  interface BrowserCommands {
    servePathBytes: (...answers: PathResponses) => Promise<void>;
    stopServingPathBytes: () => Promise<void>;
  }
}

interface Served {
  readonly page: Page;
  readonly matches: (url: URL) => boolean;
  readonly handler: (route: Route) => Promise<void>;
}

const servedBySession = new Map<string, Served[]>();

async function stopServing(sessionId: string): Promise<void> {
  const served = servedBySession.get(sessionId);
  if (served === undefined) return;
  servedBySession.delete(sessionId);
  await Promise.all(served.map(({ page, matches, handler }) => page.unroute(matches, handler)));
}

export const servePathBytes: BrowserCommand<PathResponses> = async (
  { page, sessionId },
  ...answers
) => {
  await stopServing(sessionId);
  const served: Served[] = [];
  servedBySession.set(sessionId, served);
  for (const answer of answers) {
    const matches = (url: URL) =>
      url.pathname === answer.pathname &&
      (answer.origin === undefined
        ? isLoopbackHostname(url.hostname)
        : url.origin === answer.origin);
    const body =
      typeof answer.body === 'string' ? answer.body : Buffer.from(answer.body.base64, 'base64');
    const handler = (route: Route) =>
      route.fulfill({
        status: answer.status ?? 200,
        contentType: answer.contentType,
        ...(answer.headers === undefined ? {} : { headers: { ...answer.headers } }),
        body,
      });
    served.push({ page, matches, handler });
    await page.route(matches, handler);
  }
};

export const stopServingPathBytes: BrowserCommand<[]> = ({ sessionId }) => stopServing(sessionId);
