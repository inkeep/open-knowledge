import { cleanup } from '@testing-library/react';
import { lazy, type ReactElement, type ReactNode, Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { CommentsBoundary } from '@/comments/CommentsBoundary';
import { CommentsPanelBoundary } from '@/comments/CommentsPanelBoundary';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { DocumentErrorBoundary } from '@/components/DocumentErrorBoundary';
import { catchPageNavigations } from '@/lib/page-navigation.test-helper';
import { CHUNK_RECOVERY_BOUNDARIES } from '../meta/chunk-recovery-boundaries.manifest.ts';
import { renderWithI18n } from './render-with-i18n.test-helper';

const CHUNK_LOAD_FAILURES = [
  {
    id: 'chromium-stale-build',
    provenance: 'engine-probe',
    makeError: () =>
      new TypeError(
        'Failed to fetch dynamically imported module: https://app.openknowledge.com/assets/TimelineDiffPane-BrwZkGdG.js',
      ),
  },
  {
    id: 'chromium-network-drop',
    provenance: 'engine-probe',
    makeError: () =>
      new TypeError(
        'Failed to fetch dynamically imported module: http://127.0.0.1:9/assets/GraphPanel-D56T3XSM.js',
      ),
  },
  {
    id: 'firefox-stale-build',
    provenance: 'engine-probe',
    makeError: () =>
      new TypeError(
        'error loading dynamically imported module: https://app.openknowledge.com/assets/GraphPanel-D56T3XSM.js',
      ),
  },
  {
    id: 'webkit-stale-build',
    provenance: 'engine-probe',
    makeError: () => new TypeError('Importing a module script failed.'),
  },
  {
    id: 'webkit-spa-fallback-html',
    provenance: 'engine-probe',
    makeError: () => new TypeError("'text/html' is not a valid JavaScript MIME type."),
  },
  {
    id: 'vite-css-preload',
    provenance: 'vite-source',
    makeError: () => new Error('Unable to preload CSS for /assets/TimelineDiffPane-BrwZkGdG.css'),
  },
] as const;

const ENGINE_PROBE_MEASUREMENTS = [
  {
    engine: 'chromium',
    trigger: 'chunk missing, answered 404',
    messagePrefix: 'Failed to fetch dynamically imported module: ',
  },
  {
    engine: 'chromium',
    trigger: 'chunk vanished, answered 200 text/html by the SPA fallback',
    messagePrefix: 'Failed to fetch dynamically imported module: ',
  },
  {
    engine: 'chromium',
    trigger: 'host unreachable',
    messagePrefix: 'Failed to fetch dynamically imported module: ',
  },
  {
    engine: 'firefox',
    trigger: 'chunk missing, answered 404',
    messagePrefix: 'error loading dynamically imported module: ',
  },
  {
    engine: 'firefox',
    trigger: 'chunk vanished, answered 200 text/html by the SPA fallback',
    messagePrefix: 'error loading dynamically imported module: ',
  },
  {
    engine: 'firefox',
    trigger: 'host unreachable',
    messagePrefix: 'error loading dynamically imported module: ',
  },
  {
    engine: 'webkit',
    trigger: 'chunk missing, answered 404',
    messagePrefix: 'Importing a module script failed.',
  },
  {
    engine: 'webkit',
    trigger: 'chunk vanished, answered 200 text/html by the SPA fallback',
    messagePrefix: "'text/html' is not a valid JavaScript MIME type.",
  },
  {
    engine: 'webkit',
    trigger: 'host unreachable',
    messagePrefix: 'Importing a module script failed.',
  },
] as const;

const GENERIC_CRASH_MESSAGE = "Cannot read properties of undefined (reading 'rows')";

function makeStaleChunkError(): TypeError {
  return CHUNK_LOAD_FAILURES[0].makeError();
}

function failureFixture(id: string): (typeof CHUNK_LOAD_FAILURES)[number] {
  const fixture = CHUNK_LOAD_FAILURES.find((candidate) => candidate.id === id);
  if (!fixture) throw new Error(`no chunk-failure fixture registered for "${id}"`);
  return fixture;
}

function makeWebkitSpaFallbackError(): Error {
  return failureFixture('webkit-spa-fallback-html').makeError();
}

const BOUNDARY_RENDERERS: Record<string, (children: ReactNode) => ReactElement> = {
  'app-root': (children) => <AppErrorBoundary>{children}</AppErrorBoundary>,
  document: (children) => (
    <DocumentErrorBoundary activeDocName="alpha.md" onRecycle={() => {}}>
      {children}
    </DocumentErrorBoundary>
  ),
  comments: (children) => <CommentsBoundary>{children}</CommentsBoundary>,
  'comments-panel': (children) => <CommentsPanelBoundary>{children}</CommentsPanelBoundary>,
};

const SUITE_PATH = 'tests/foundation/stale-chunk-recovery.browser.test.tsx';

const SURFACE_OWNING_BOUNDARY_IDS = CHUNK_RECOVERY_BOUNDARIES.filter(
  (entry) => entry.testPath === SUITE_PATH && entry.surfaceOwning,
).map((entry) => entry.id);

const SUITE_BOUNDARY_IDS = CHUNK_RECOVERY_BOUNDARIES.filter(
  (entry) => entry.testPath === SUITE_PATH,
).map((entry) => entry.id);

function renderUnderBoundary(boundaryId: string, children: ReactNode): void {
  const wrap = BOUNDARY_RENDERERS[boundaryId];
  if (!wrap) throw new Error(`no renderer registered for boundary "${boundaryId}"`);
  renderWithI18n(wrap(children));
}

async function mountRejectingChunk(
  boundaryId: string,
  makeError: () => Error,
): Promise<HTMLElement> {
  const Chunk = lazy(() => Promise.reject(makeError()));
  renderUnderBoundary(
    boundaryId,
    <Suspense fallback={<span data-testid="chunk-pending">pending</span>}>
      <Chunk />
    </Suspense>,
  );
  const alert = page.getByRole('alert');
  await expect.element(alert).toBeInTheDocument();
  return alert.element();
}

async function mountThrowingChild(boundaryId: string, message: string): Promise<HTMLElement> {
  function Throwing(): ReactElement {
    throw new Error(message);
  }
  renderUnderBoundary(boundaryId, <Throwing />);
  const alert = page.getByRole('alert');
  await expect.element(alert).toBeInTheDocument();
  return alert.element();
}

function templateOf(alert: HTMLElement, rawMessage: string): string {
  return (alert.textContent ?? '').split(rawMessage).join('<error-message>');
}

beforeEach(() => {
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('the chunk-failure fixture table against the recorded engine-probe matrix', () => {
  test.each(ENGINE_PROBE_MEASUREMENTS)(
    '$engine, $trigger: the measured message shape has a fixture',
    ({ messagePrefix }) => {
      const covering = CHUNK_LOAD_FAILURES.filter((fixture) =>
        fixture.makeError().message.startsWith(messagePrefix),
      );
      expect(
        covering,
        `no chunk-failure fixture message starts with ${JSON.stringify(messagePrefix)}`,
      ).not.toEqual([]);
    },
  );

  test('every fixture labelled engine-probe matches a recorded measurement', () => {
    const unmeasured = CHUNK_LOAD_FAILURES.filter(
      (fixture) =>
        fixture.provenance === 'engine-probe' &&
        !ENGINE_PROBE_MEASUREMENTS.some((row) =>
          fixture.makeError().message.startsWith(row.messagePrefix),
        ),
    ).map((fixture) => fixture.id);
    expect(CHUNK_LOAD_FAILURES.some((fixture) => fixture.provenance === 'engine-probe')).toBe(true);
    expect(unmeasured).toEqual([]);
  });
});

describe('a rejected build-chunk import', () => {
  test.each(CHUNK_LOAD_FAILURES)(
    '$id: the app-shell boundary offers a recovery that loads the page',
    async ({ makeError }) => {
      const navigations = catchPageNavigations();
      await mountRejectingChunk('app-root', makeError);

      await page.getByRole('button', { name: 'Reload', exact: true }).click();

      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
    },
  );

  test('the offered recovery is a page load, because resetting the boundary cannot restore the surface', async () => {
    const navigations = catchPageNavigations();
    let attempts = 0;
    const Chunk = lazy(() => {
      attempts += 1;
      if (attempts === 1) return Promise.reject(makeStaleChunkError());
      return Promise.resolve({
        default: () => <span data-testid="recovered-surface">surface</span>,
      });
    });

    renderWithI18n(
      <AppErrorBoundary>
        <Suspense fallback={null}>
          <Chunk />
        </Suspense>
      </AppErrorBoundary>,
    );
    await expect.element(page.getByRole('alert')).toBeInTheDocument();
    await page.getByRole('button', { name: 'Reload', exact: true }).click();

    expect(page.getByTestId('recovered-surface').query()).toBeNull();
    expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
  });

  test('an ordinary render crash keeps the generic shell treatment and navigates nowhere', async () => {
    const navigations = catchPageNavigations();
    const alert = await mountThrowingChild('app-root', GENERIC_CRASH_MESSAGE);

    expect(alert.getAttribute('data-slot')).toBe('app-error-boundary');
    expect(alert.textContent).toContain('Something went wrong');
    await page.getByRole('button', { name: 'Show details', exact: true }).click();
    await expect.element(page.getByText(GENERIC_CRASH_MESSAGE, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Try again', exact: true }).click();
    expect(navigations).toEqual([]);
  });

  test('repeated chunk failures in one session never reload the page unattended', async () => {
    const navigations = catchPageNavigations();
    for (let occurrence = 0; occurrence < 3; occurrence += 1) {
      await mountRejectingChunk('app-root', makeStaleChunkError);
      if (occurrence < 2) cleanup();
    }

    expect(navigations).toEqual([]);

    await page.getByRole('button', { name: 'Reload', exact: true }).click();
    expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
  });
});

describe('chunk-error classification across every mountable boundary', () => {
  test('this suite mounts exactly the boundaries the manifest assigns to it', () => {
    expect(Object.keys(BOUNDARY_RENDERERS).sort()).toEqual([...SUITE_BOUNDARY_IDS].sort());
  });

  test.each(SUITE_BOUNDARY_IDS)(
    '%s: a stale chunk reads differently from an ordinary crash',
    async (boundaryId) => {
      const chunkError = makeStaleChunkError();
      const chunkAlert = await mountRejectingChunk(boundaryId, () => chunkError);
      const chunkTemplate = templateOf(chunkAlert, chunkError.message);
      cleanup();

      const genericAlert = await mountThrowingChild(boundaryId, GENERIC_CRASH_MESSAGE);
      const genericTemplate = templateOf(genericAlert, GENERIC_CRASH_MESSAGE);

      expect(chunkTemplate).not.toBe(genericTemplate);
    },
  );

  test.each(SURFACE_OWNING_BOUNDARY_IDS)(
    '%s: a stale chunk offers a recovery that loads the page',
    async (boundaryId) => {
      const navigations = catchPageNavigations();
      await mountRejectingChunk(boundaryId, makeStaleChunkError);

      await page.getByRole('button', { name: 'Reload', exact: true }).click();

      expect(navigations.map(({ navigationType }) => navigationType)).toEqual(['reload']);
    },
  );

  test.each(SUITE_BOUNDARY_IDS)(
    '%s: the WebKit SPA-fallback chunk failure reads the same as any other stale chunk',
    async (boundaryId) => {
      const staleError = makeStaleChunkError();
      const staleAlert = await mountRejectingChunk(boundaryId, () => staleError);
      const staleTemplate = templateOf(staleAlert, staleError.message);
      expect(staleTemplate.length).toBeGreaterThan(0);
      cleanup();

      const genericAlert = await mountThrowingChild(boundaryId, GENERIC_CRASH_MESSAGE);
      const genericTemplate = templateOf(genericAlert, GENERIC_CRASH_MESSAGE);
      cleanup();

      const mimeError = makeWebkitSpaFallbackError();
      const mimeAlert = await mountRejectingChunk(boundaryId, () => mimeError);
      const mimeTemplate = templateOf(mimeAlert, mimeError.message);

      expect(mimeTemplate).not.toBe(genericTemplate);
      expect(mimeTemplate).toBe(staleTemplate);
    },
  );
});
