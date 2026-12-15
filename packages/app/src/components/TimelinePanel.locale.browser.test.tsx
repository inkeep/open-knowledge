import type { TimelineEntry } from '@inkeep/openknowledge-core/types/timeline';
import { act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TimelineContent } from '@/components/TimelinePanel';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import { queryClient } from '@/lib/data/query-client';
import { i18n } from '@/lib/i18n';
import {
  documentMetadataAnswer,
  listsDocumentVersions,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock(import('../lib/acp/activity-clock'), () => ({
  useActivityClock: () => Date.now(),
}));

const DOCUMENT = 'notes';
const EDITOR = 'Ada';
const NOW = Date.UTC(2026, 9, 23, 20, 15, 30);
const DAY_MS = 86_400_000;
const POLISH = {
  timeline: 'Oś czasu',
  justNow: 'teraz',
} as const;

function entry(version: string, msAgo: number): TimelineEntry {
  return {
    version,
    previousVersion: null,
    startedAt: new Date(NOW - msAgo - 60_000).toISOString(),
    endedAt: new Date(NOW - msAgo).toISOString(),
    rename: null,
    contributors: [
      { createdBy: { userId: EDITOR, name: EDITOR, image: null, email: '' }, actor: null },
    ],
    summaries: [],
  };
}

const EARLIER = entry('3f9c2a1'.padEnd(40, '0'), 10 * DAY_MS);
const RECENT = entry('8b41d07'.padEnd(40, '0'), 5_000);
const LISTED: readonly TimelineEntry[] = [RECENT, EARLIER];

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const metadata = documentMetadataAnswer(request);
  if (metadata !== null) return metadata;
  if (listsDocumentVersions(request)) return Response.json({ items: LISTED, nextCursor: null });
  return new Response(null, { status: 404 });
}

function text(element: Element | null | undefined): string | null {
  return element?.textContent?.trim() ?? null;
}

function rowOf(listed: TimelineEntry): Element | null {
  return (
    document
      .querySelector(`time[datetime="${listed.endedAt}"]`)
      ?.closest('[data-testid="timeline-entry"]') ?? null
  );
}

function calendarDate(locale: 'pl' | undefined, listed: TimelineEntry): string {
  return new Intl.DateTimeFormat(locale).format(new Date(listed.endedAt));
}

function wordsOnScreen() {
  return {
    title: text(document.querySelector('[data-slot="panel-title"]')),
    recentTime: text(rowOf(RECENT)?.querySelector('time')),
    earlierTime: text(rowOf(EARLIER)?.querySelector('time')),
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', answer);
  publishListedDocuments({ notes: 'notes.md' });
});

afterEach(async () => {
  cleanup();
  queryClient.clear();
  await act(() => dynamicActivate('en'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('page Timeline dates follow the member’s language', () => {
  test('with Polish active before the Timeline opens, a version older than a week formats its date the Polish way rather than the browser’s', async () => {
    expect(calendarDate(undefined, EARLIER)).not.toBe(calendarDate('pl', EARLIER));
    await act(() => dynamicActivate('pl'));
    expect(i18n.locale).toBe('pl');

    renderWithI18n(
      <TooltipProvider>
        <div className="h-[32rem]">
          <TimelineContent docName={DOCUMENT} onScreen />
        </div>
      </TooltipProvider>,
    );
    await expect
      .poll(() => document.querySelectorAll('[data-testid="timeline-entry"]').length)
      .toBe(LISTED.length);

    expect(wordsOnScreen()).toEqual({
      title: POLISH.timeline,
      recentTime: POLISH.justNow,
      earlierTime: calendarDate('pl', EARLIER),
    });
  });
});
