import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { BrowserContext, Frame, Page } from 'playwright';
import { createServer, type Plugin } from 'vite';
import type { BrowserCommand } from 'vitest/node';
import { isLoopbackHostname } from '../../../../test-support/no-net-connect-loopback.ts';
import { RENDERER_DEDUPE } from '../../vite.dedupe.ts';
import { rendererTransforms } from '../../vite.renderer-transforms.ts';
import type {
  SentryPageLoadReport,
  SentryPageLoadScenario,
} from './sentry-page-load-page.test-helper.ts';

type Action = 'prepare' | 'dispose' | SentryPageLoadScenario;

declare module 'vitest/browser' {
  interface BrowserCommands {
    sentryPageLoad: {
      (action: 'prepare' | 'dispose'): Promise<void>;
      (action: SentryPageLoadScenario): Promise<SentryPageLoadReport>;
    };
  }
}

interface Fixture {
  page: Page;
  resources: AsyncDisposableStack;
  evidence: FixtureEvidence;
  preparedLoads: number;
}

interface FixtureEvidence {
  phase: string;
  loads: number;
  blocked: string[];
  errors: string[];
}

type Preparation = { status: 'ready'; fixture: Fixture } | { status: 'failed'; error: unknown };

interface HeldFixture {
  ready: Promise<Preparation>;
  dispose: () => Promise<void>;
}

const fixtures = new Map<string, HeldFixture>();
const appRoot = fileURLToPath(new URL('../../', import.meta.url));
const srcDir = fileURLToPath(new URL('../../src/', import.meta.url));
const sdkEntry = fileURLToPath(import.meta.resolve('@sentry/react'));
const sdkAdapterId = '\0ok:sentry-page-load-sdk';

function sdkAdapter(): Plugin {
  return {
    name: 'ok:sentry-page-load-sdk',
    enforce: 'pre',
    resolveId(id) {
      if (id === '@sentry/react') return sdkAdapterId;
    },
    load(id) {
      if (id !== sdkAdapterId) return;
      return `
export * from '@sentry/react-original';
import * as actual from '@sentry/react-original';
import { withStubTransport, sentryPageLoadEnvelopes } from '/src/sentry-page-load.test-helper.ts';
export const init = withStubTransport(actual, sentryPageLoadEnvelopes).init;
`;
    },
  };
}

function fixtureFailure(
  evidence: FixtureEvidence,
  cause: unknown,
  preparedLoads: number | null,
): Error {
  return new Error(
    `Sentry fixture failed during ${evidence.phase}: ${JSON.stringify({ ...evidence, preparedLoads })}`,
    { cause },
  );
}

async function createFixture(parent: BrowserContext, deadline: number): Promise<Fixture> {
  const evidence: FixtureEvidence = { phase: 'server creation', loads: 0, blocked: [], errors: [] };
  const preparationTimeout = () => {
    const remaining = Math.floor((deadline - performance.now()) / 2);
    if (remaining <= 0)
      throw new Error('Sentry fixture preparation budget exhausted; wait not started');
    return remaining;
  };
  try {
    await using resources = new AsyncDisposableStack();
    const cacheRoot = await mkdtemp(join(tmpdir(), 'ok-sentry-page-load-'));
    const cacheDir = join(cacheRoot, 'node_modules', '.vite');
    resources.defer(() => rm(cacheRoot, { recursive: true, force: true }));
    const server = await createServer({
      configFile: false,
      envDir: false,
      root: appRoot,
      mode: 'development',
      cacheDir,
      clearScreen: false,
      plugins: [sdkAdapter(), ...rendererTransforms()],
      resolve: {
        conditions: ['module', 'browser', 'development'],
        alias: [
          { find: /^@\//, replacement: srcDir },
          { find: /^@sentry\/react-original$/, replacement: sdkEntry },
        ],
        dedupe: [...RENDERER_DEDUPE],
      },
      define: {
        'import.meta.env.VITE_SENTRY_DSN': JSON.stringify('https://public@sentry.test/1'),
        'import.meta.env.VITE_SENTRY_TRACES_SAMPLE_RATE': JSON.stringify('1'),
        'import.meta.env.VITE_SENTRY_ENVIRONMENT': JSON.stringify('production'),
        'import.meta.env.VITE_SENTRY_RELEASE': JSON.stringify('test'),
      },
      optimizeDeps: {
        noDiscovery: true,
        include: [
          '@sentry/react-original',
          '@inkeep/openknowledge-core > diff-match-patch',
          'react',
          'react-dom',
          'react/compiler-runtime',
          'react/jsx-dev-runtime',
          'react/jsx-runtime',
          'web-vitals/attribution',
          'yaml',
          'zod',
        ],
      },
      server: { host: '127.0.0.1', port: 0, strictPort: true, watch: null },
    });
    resources.defer(() => server.close());
    evidence.phase = 'server listening';
    await server.listen();
    const url = server.resolvedUrls?.local[0];
    if (url === undefined) throw new Error('Sentry fixture has no listening URL');
    const browser = parent.browser();
    if (browser === null) throw new Error('Sentry fixture requires the Playwright browser');
    evidence.phase = 'browser context creation';
    const context = await browser.newContext();
    resources.defer(() => context.close());
    await context.route(
      (requestUrl) => !isLoopbackHostname(requestUrl.hostname),
      async (route) => {
        evidence.blocked.push(route.request().url());
        await route.abort('blockedbyclient');
      },
    );
    const page = await context.newPage();
    page.on('pageerror', (error) => evidence.errors.push(error.message));
    page.on('load', () => {
      evidence.loads += 1;
    });
    evidence.phase = 'fixture document navigation';
    await page.goto(new URL('/tests/foundation/sentry-page-load.html', url).href, {
      timeout: preparationTimeout(),
    });
    evidence.phase = 'fixture entry readiness';
    await page.waitForFunction(() => window.__sentryPageLoadFixture !== undefined, null, {
      timeout: preparationTimeout(),
    });
    return { page, resources: resources.move(), evidence, preparedLoads: evidence.loads };
  } catch (cause) {
    throw fixtureFailure(evidence, cause, null);
  }
}

async function reportPageLoad(
  fixture: Fixture,
  scenario: SentryPageLoadScenario,
): Promise<SentryPageLoadReport> {
  const { page, evidence } = fixture;
  try {
    const timeout = scenario === 'before-tracing' ? 5_000 : 4_000;
    page.setDefaultTimeout(timeout);
    evidence.phase = 'largest contentful paint';
    await page.waitForFunction(
      (mode) => window.__sentryPageLoadFixture.showContent(mode),
      scenario,
      {
        timeout,
      },
    );
    const loadTracing = async () => {
      evidence.phase = 'Sentry bootstrap import';
      await page.evaluate(() => window.__sentryPageLoadFixture.loadTracing());
      evidence.phase = 'BrowserTracing readiness';
      await page.waitForFunction(() => window.__sentryPageLoadFixture.tracingReady(), null, {
        timeout,
      });
    };
    let marks: Pick<SentryPageLoadReport, 'beforeMarks' | 'afterMarks'>;
    if (scenario === 'before-tracing') {
      evidence.phase = 'native long animation frame before tracing';
      await page.waitForFunction(() => window.__sentryPageLoadFixture.stall(), null, { timeout });
      evidence.phase = 'first content marks';
      marks = await page.evaluate(() => window.__sentryPageLoadFixture.reportFirstContent());
      await loadTracing();
    } else {
      await loadTracing();
      evidence.phase = 'native long animation frame after tracing';
      await page.waitForFunction(() => window.__sentryPageLoadFixture.stall(), null, { timeout });
      evidence.phase = 'layout shift and resource entries';
      await page.waitForFunction(
        () => window.__sentryPageLoadFixture.shiftParagraphAndLoadResources(),
        null,
        { timeout },
      );
      evidence.phase = 'first content marks';
      marks = await page.evaluate(() => window.__sentryPageLoadFixture.reportFirstContent());
    }
    evidence.phase = 'page-load transaction envelope';
    await page.waitForFunction(() => window.__sentryPageLoadFixture.transactionReady(), null, {
      timeout,
    });
    if (scenario === 'after-tracing') {
      evidence.phase = 'navigation and click preparation';
      const { x, y } = await page.evaluate(() =>
        window.__sentryPageLoadFixture.prepareClickAndNavigation(),
      );
      evidence.phase = 'driver click';
      await page.mouse.click(x, y);
      evidence.phase = 'error capture';
      await page.evaluate(() => window.__sentryPageLoadFixture.captureErrors());
      evidence.phase = 'error envelopes';
      await page.waitForFunction(() => window.__sentryPageLoadFixture.errorsReady(), null, {
        timeout,
      });
    }
    evidence.phase = 'report readback';
    const report = await page.evaluate(() => window.__sentryPageLoadFixture.readReport());
    evidence.phase = 'scenario document reload check';
    if (evidence.loads > fixture.preparedLoads)
      throw new Error('Sentry fixture document reloaded during its scenario');
    evidence.phase = 'blocked network request check';
    if (evidence.blocked.length > 0) {
      throw new Error(`Sentry fixture blocked network requests: ${evidence.blocked.join(', ')}`);
    }
    return { ...report, ...marks };
  } catch (cause) {
    throw fixtureFailure(evidence, cause, fixture.preparedLoads);
  }
}

export const sentryPageLoad: BrowserCommand<[Action]> = async (command, action) => {
  const { context, page, frame, project: brain, sessionId, testPath } = command;
  if (testPath === undefined) throw new Error('Sentry fixture requires its owning test file');
  const key = `${sessionId}:${testPath}`;
  if (action === 'dispose') {
    await fixtures.get(key)?.dispose();
    return;
  }
  if (action === 'prepare') {
    const deadline = performance.now() + brain.config.hookTimeout;
    if (fixtures.has(key)) throw new Error('Sentry fixture is already prepared for this file');
    const ownerFrame = await frame();
    const ready: Promise<Preparation> = createFixture(context, deadline).then(
      (fixture): Preparation => ({ status: 'ready', fixture }),
      (error: unknown): Preparation => ({ status: 'failed', error }),
    );
    let closing: Promise<void> | undefined;
    const held: HeldFixture = {
      ready,
      dispose() {
        if (fixtures.get(key) === held) fixtures.delete(key);
        page.off('framedetached', onFrameDetached);
        page.off('close', onOwnerLost);
        page.off('crash', onOwnerLost);
        closing ??= ready.then(async (result) => {
          if (result.status === 'ready') await result.fixture.resources.disposeAsync();
        });
        return closing;
      },
    };
    const onOwnerLost = () => {
      void held.dispose().catch((error: unknown) => {
        brain.vitest.state.catchError(error, 'Sentry fixture cleanup');
      });
    };
    const onFrameDetached = (detached: Frame) => {
      if (detached === ownerFrame) onOwnerLost();
    };
    fixtures.set(key, held);
    page.on('framedetached', onFrameDetached);
    page.once('close', onOwnerLost);
    page.once('crash', onOwnerLost);
    brain.vitest.onClose(() => held.dispose());
    if (ownerFrame.isDetached() || page.isClosed()) onOwnerLost();
    const result = await ready;
    if (result.status === 'failed') throw result.error;
    if (fixtures.get(key) !== held) throw new Error('Sentry fixture owner closed during setup');
    return;
  }
  if (action !== 'before-tracing' && action !== 'after-tracing') {
    throw new Error(`Unknown Sentry fixture action: ${action}`);
  }
  const held = fixtures.get(key);
  if (held === undefined) throw new Error('Sentry fixture was not prepared for this file');
  const result = await held.ready;
  if (result.status === 'failed') throw result.error;
  const report = await reportPageLoad(result.fixture, action);
  if (fixtures.get(key) !== held)
    throw new Error('Sentry fixture owner closed during its scenario');
  return report;
};
