import * as Sentry from '@sentry/react';
import { hashFromFolderPath } from '@/lib/doc-hash';
import { mark } from '@/lib/perf';
import { firstContent, pageListReady } from '@/lib/perf/startup-marks';
import {
  addressCanaryPage,
  blockMainThread,
  CANARY_PAGE_PATH,
  CANARY_TOKEN,
  navigateToCanaryInvitation,
  navigateToSecondCanaryPage,
  nextFrame,
  SECOND_CANARY_PAGE_PATH,
  sentErrors,
  sentryPageLoadEnvelopes,
  sentTransactions,
  UNADDRESSED_CANARY_PAGE_PATH,
} from '../../src/sentry-page-load.test-helper';

export type SentryPageLoadScenario = 'before-tracing' | 'after-tracing';

export interface SentryPageLoadReport {
  envelopes: unknown[];
  timeOrigin: number;
  origin: string;
  beforeMarks: number;
  afterMarks: number;
  largestPaintSeen: boolean;
  stallSeen: boolean;
}

const observations = { largestPaintSeen: false, stallSeen: false };

function performanceEntry(
  type: string,
  matches: (entry: PerformanceEntry) => boolean,
): Promise<void> {
  return new Promise((resolve) => {
    const observer = new PerformanceObserver((list) => {
      if (!list.getEntries().some(matches)) return;
      observer.disconnect();
      resolve();
    });
    observer.observe({ type, buffered: true });
  });
}

async function showContent(scenario: SentryPageLoadScenario): Promise<boolean> {
  addressCanaryPage();
  const largestPaint = performanceEntry('largest-contentful-paint', () => true);
  const heading = document.createElement('h1');
  if (scenario === 'after-tracing') {
    heading.id = `${CANARY_TOKEN}-heading`;
    heading.title = CANARY_PAGE_PATH;
  }
  heading.textContent =
    scenario === 'before-tracing'
      ? 'Content that was ready before page-load tracing arrived'
      : 'Launch plans for the quarter, written large enough to be the largest paint';
  heading.style.fontSize = '64px';
  document.body.append(heading);
  await largestPaint;
  observations.largestPaintSeen = true;
  return true;
}

async function stall(): Promise<boolean> {
  const since = performance.now();
  const stallSeen = performanceEntry(
    'long-animation-frame',
    (entry) => entry.duration >= 100 && entry.startTime + entry.duration > since,
  );
  const taskDone = new Promise<void>((resolve) => {
    setTimeout(() => {
      requestAnimationFrame(() => {});
      blockMainThread(150);
      resolve();
    });
  });
  await Promise.all([taskDone, stallSeen]);
  observations.stallSeen = true;
  return true;
}

async function loadTracing(): Promise<void> {
  (await import('../../src/sentry')).setSentrySignedIn(true);
}

function tracingReady(): boolean {
  return Sentry.getClient()?.getIntegrationByName('BrowserTracing') !== undefined;
}

async function shiftParagraphAndLoadResources(): Promise<boolean> {
  const paragraph = document.createElement('p');
  paragraph.setAttribute('aria-label', CANARY_PAGE_PATH);
  paragraph.textContent = 'This paragraph moves when a banner appears above it';
  document.body.append(paragraph);
  await nextFrame();
  await nextFrame();
  const banner = document.createElement('div');
  banner.style.height = '240px';
  paragraph.before(banner);
  await nextFrame();
  await nextFrame();

  const resourcesSeen = performanceEntry(
    'resource',
    () =>
      performance.getEntriesByType('resource').filter((entry) => entry.name.includes(CANARY_TOKEN))
        .length === 2,
  );
  const image = document.createElement('img');
  image.alt = CANARY_PAGE_PATH;
  image.src = `/workspace/brain/${encodeURI(CANARY_PAGE_PATH)}.png`;
  document.body.append(image);
  mark('ok/sync/resolve', { documentPath: CANARY_PAGE_PATH });
  console.info(`opened ${CANARY_PAGE_PATH}`);
  await fetch(`/api/documents/lookup?path=${encodeURIComponent(`${CANARY_PAGE_PATH}.md`)}`);
  await resourcesSeen;
  return true;
}

function reportFirstContent(): Pick<SentryPageLoadReport, 'beforeMarks' | 'afterMarks'> {
  const beforeMarks = performance.now();
  pageListReady();
  firstContent();
  const afterMarks = performance.now();
  return { beforeMarks, afterMarks };
}

function prepareClickAndNavigation(): { x: number; y: number } {
  for (const folder of ['web', 'production', 'api']) {
    history.pushState(null, '', `${location.pathname}${hashFromFolderPath(folder)}`);
  }
  const button = document.createElement('button');
  button.id = `${CANARY_TOKEN} button.x`;
  button.className = 'open-page';
  button.setAttribute('aria-label', `[Draft] ${CANARY_TOKEN} roadmap`);
  button.title = `[Draft] ${CANARY_TOKEN} roadmap`;
  button.textContent = 'Open';
  button.style.position = 'fixed';
  button.style.top = '0';
  button.style.left = '0';
  document.body.append(button);
  navigateToSecondCanaryPage();
  console.info(`opened ${SECOND_CANARY_PAGE_PATH}`);
  navigateToCanaryInvitation();
  const rect = button.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  if (document.elementFromPoint(x, y) !== button) {
    throw new Error('Sentry fixture button does not receive pointer input at its center');
  }
  return { x, y };
}

function captureErrors(): void {
  try {
    throw new Error(
      `could not open ${SECOND_CANARY_PAGE_PATH} after ${CANARY_PAGE_PATH} (Launch ${CANARY_TOKEN} day): saving ${CANARY_PAGE_PATH}.md, /${CANARY_PAGE_PATH} and ${CANARY_PAGE_PATH}/child failed for Launch ${CANARY_TOKEN} day.`,
    );
  } catch (error) {
    Sentry.captureException(error);
  }
  Sentry.captureException(
    Object.assign(new Error(`Sync timed out for "${UNADDRESSED_CANARY_PAGE_PATH}" after 5000ms`), {
      documentPath: UNADDRESSED_CANARY_PAGE_PATH,
    }),
  );
}

const fixture = {
  showContent,
  stall,
  loadTracing,
  tracingReady,
  shiftParagraphAndLoadResources,
  reportFirstContent,
  transactionReady: () => sentTransactions(sentryPageLoadEnvelopes).length === 1,
  prepareClickAndNavigation,
  captureErrors,
  errorsReady: () => sentErrors(sentryPageLoadEnvelopes).length === 2,
  readReport: () => ({
    ...observations,
    envelopes: sentryPageLoadEnvelopes,
    timeOrigin: performance.timeOrigin,
    origin: location.origin,
  }),
};

declare global {
  interface Window {
    __sentryPageLoadFixture: typeof fixture;
  }
}

window.__sentryPageLoadFixture = fixture;
