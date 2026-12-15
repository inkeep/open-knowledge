import type { SupportedLocale } from '@inkeep/openknowledge-core/i18n/locales';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FILE_HISTORY_POLL_BASE_MS, FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { FileViewerRegion } from '@/components/file-viewer-region';
import { TooltipProvider } from '@/components/ui/tooltip';
import { dynamicActivate } from '@/lib/activate-locale';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { i18n } from '@/lib/i18n';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

vi.mock(import('../lib/acp/activity-clock'), () => ({
  useActivityClock: () => Date.now(),
}));

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const FILE_NAME = 'archive.zip';
const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/[^/]+/download$`,
);
const NOW = Date.UTC(2026, 9, 23, 20, 15, 30);
const DAY_MS = 86_400_000;
const CONNECTIVITY_RETRY_AFTER_SWITCH_MS = 4_000;
const RECONNECT_RETRY_SPACING_MS = 1_000;
const ABSOLUTE_TIME: Intl.DateTimeFormatOptions = {
  month: 'short',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
};

type Locale = Extract<SupportedLocale, 'en' | 'pl' | 'fr'>;
type StatusLocale = Extract<Locale, 'en' | 'pl'>;

interface RowCopy {
  readonly timeline: string;
  readonly current: string;
  readonly justNow: string;
  readonly uploaded: string;
  readonly restoredFromEarlier: string;
  readonly bytes658: string;
  readonly restoredTo: (date: string) => string;
  readonly versionFrom: (date: string) => string;
}

const COPY: Record<Locale, RowCopy> = {
  en: {
    timeline: 'Timeline',
    current: 'Current',
    justNow: 'now',
    uploaded: 'Uploaded',
    restoredFromEarlier: 'Restored from an earlier version',
    bytes658: '658 B',
    restoredTo: (date) => `Restored to the version from ${date}`,
    versionFrom: (date) => `Version from ${date}`,
  },
  pl: {
    timeline: 'Oś czasu',
    current: 'Bieżący',
    justNow: 'teraz',
    uploaded: 'Przesłano',
    restoredFromEarlier: 'Przywrócono z wcześniejszej wersji',
    bytes658: '658 B',
    restoredTo: (date) => `Przywrócono wersję z ${date}`,
    versionFrom: (date) => `Wersja z ${date}`,
  },
  fr: {
    timeline: 'Chronologie',
    current: 'Actuel',
    justNow: 'maintenant',
    uploaded: 'Envoyé',
    restoredFromEarlier: 'Restauration d’une version antérieure',
    bytes658: '658 o',
    restoredTo: (date) => `Restauré à la version du ${date}`,
    versionFrom: (date) => `Version du ${date}`,
  },
};

const HISTORY_UNAVAILABLE: Record<StatusLocale, string> = {
  en: 'History unavailable',
  pl: 'Historia niedostępna',
};

const NOT_AVAILABLE_OFFLINE: Record<StatusLocale, string> = {
  en: 'Not available offline. This will load when you reconnect.',
  pl: 'Niedostępne w trybie offline. Wczyta się po ponownym połączeniu.',
};

const RESTORED: Record<StatusLocale, string> = {
  en: 'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
  pl: 'Przywrócono. Inni zobaczą to po odświeżeniu widoku; synchronizowane foldery zaktualizują się przy następnej synchronizacji.',
};

function version(id: string, msAgo: number, overrides: Partial<AssetVersion> = {}): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: FILE_NAME,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 658,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(NOW - msAgo).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

const CURRENT = version(versionIdOf('v6'), 2_000, { current: true });
const RESTORE = version(versionIdOf('v5'), 10_000, {
  source: 'restored',
  restoredFrom: versionIdOf('v1'),
});
const OLDEST = version(versionIdOf('v1'), 10 * DAY_MS);
const LISTED: readonly AssetVersion[] = [
  CURRENT,
  RESTORE,
  version(versionIdOf('v4'), 20_000),
  version(versionIdOf('v3'), 25_000),
  version(versionIdOf('v2'), 30_000),
  OLDEST,
];

type ListAnswer = 'listed' | 'refused' | 'unreachable';

let listed: AssetVersion[] = [];
let listAnswer: ListAnswer = 'listed';
let listRequests = 0;
let probeAnswer: 'served' | 'unreachable' = 'served';
let probeRequests = 0;

function answerRestore(from: string): Response {
  const source = listed.find((entry) => entry.version === from);
  if (source === undefined)
    return publicApiError(404, 'NOT_FOUND', 'No version', { resource: 'version' });
  const restored = version(versionIdOf('restore'), 0, {
    etag: source.etag,
    source: 'restored',
    restoredFrom: from,
    current: true,
  });
  listed = [restored, ...listed.map((entry) => ({ ...entry, current: false }))];
  return Response.json({
    etag: restored.etag,
    version: restored.version,
    restoredAt: restored.createdAt,
  });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  const ofFile = versions !== null && versions.assetId === assetIdOf(PATH);
  if (ofFile && versions.kind === 'list') {
    listRequests += 1;
    if (listAnswer === 'unreachable') throw new TypeError('Failed to fetch');
    if (listAnswer === 'refused') return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    return Response.json({ items: listed, nextCursor: null });
  }
  if (ofFile && versions.kind === 'restore') return answerRestore(versions.version);
  const { pathname } = new URL(request.url);
  if (VERSION_DOWNLOAD.test(pathname) || pathname === `/v1/brains/${BRAIN}/assets/download`) {
    if (request.method === 'HEAD') {
      probeRequests += 1;
      if (probeAnswer === 'unreachable') throw new TypeError('Failed to fetch');
    }
    return new Response(null, { status: 200 });
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function text(element: Element | null | undefined): string | null {
  return element?.textContent?.trim() ?? null;
}

function rowLines(column: Element | null) {
  const time = column?.querySelector('time');
  return {
    badge: text(column?.querySelector('[data-slot="badge"]')),
    time: text(time),
    timeTitle: time?.getAttribute('title') ?? null,
    detail: text(column?.querySelector(':scope > span:nth-of-type(2)')),
  };
}

function versionRow(id: string) {
  return rowLines(
    document.querySelector(
      `[data-version="${id}"] [data-testid="file-version-row"] > span:nth-of-type(2)`,
    ),
  );
}

function panelTitle(): string | null {
  return text(document.querySelector('[data-slot="panel-title"]'));
}

function failureText(): string | null {
  return text(document.querySelector('[data-testid="file-history-failure"]'));
}

function regionText(region: string): string | null {
  return text(document.querySelector(`[data-testid="${region}"]`));
}

function absoluteTime(locale: Locale | undefined, entry: AssetVersion): string {
  return new Intl.DateTimeFormat(locale, ABSOLUTE_TIME).format(new Date(entry.createdAt));
}

function calendarDate(locale: Locale | undefined, entry: AssetVersion): string {
  return new Intl.DateTimeFormat(locale).format(new Date(entry.createdAt));
}

function expectBrowserFormatsDatesDifferentlyFrom(locale: Locale) {
  expect(absoluteTime(undefined, CURRENT)).not.toBe(absoluteTime(locale, CURRENT));
  expect(calendarDate(undefined, OLDEST)).not.toBe(calendarDate(locale, OLDEST));
}

function wordsOnScreen() {
  const current = versionRow(CURRENT.version);
  const restore = versionRow(RESTORE.version);
  return {
    current: { badge: current.badge, time: current.time, detail: current.detail },
    restore: { time: restore.time, detail: restore.detail },
  };
}

function wordsIn(locale: Locale): ReturnType<typeof wordsOnScreen> {
  const copy = COPY[locale];
  return {
    current: {
      badge: copy.current,
      time: copy.justNow,
      detail: `${copy.uploaded} · ${copy.bytes658}`,
    },
    restore: { time: copy.justNow, detail: `${copy.restoredFromEarlier} · ${copy.bytes658}` },
  };
}

function datesOnScreen() {
  const oldest = versionRow(OLDEST.version);
  return {
    currentTitle: versionRow(CURRENT.version).timeTitle,
    restoreTitle: versionRow(RESTORE.version).timeTitle,
    restoredFromLink: text(
      document.querySelector(
        `[data-version="${RESTORE.version}"] [data-testid="file-version-restored-from"]`,
      ),
    ),
    oldestTime: oldest.time,
    oldestTitle: oldest.timeTitle,
  };
}

function datesIn(locale: Locale): ReturnType<typeof datesOnScreen> {
  return {
    currentTitle: absoluteTime(locale, CURRENT),
    restoreTitle: absoluteTime(locale, RESTORE),
    restoredFromLink: COPY[locale].restoredTo(absoluteTime(locale, OLDEST)),
    oldestTime: calendarDate(locale, OLDEST),
    oldestTitle: absoluteTime(locale, OLDEST),
  };
}

function Timeline() {
  return (
    <TooltipProvider>
      <div className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </TooltipProvider>
  );
}

type Panel = 'on screen' | 'collapsed';

function TimelineBesideViewer({ panel }: { readonly panel: Panel }) {
  return (
    <TooltipProvider>
      <div data-testid="viewer" className="relative h-96">
        <FileVersionPreviewHost path={PATH}>
          <FileViewerRegion name={FILE_NAME}>{null}</FileViewerRegion>
        </FileVersionPreviewHost>
      </div>
      <div className="h-[32rem]" inert={panel === 'collapsed'}>
        <FileTimeline path={PATH} onScreen={panel === 'on screen'} />
      </div>
    </TooltipProvider>
  );
}

async function activate(locale: Locale): Promise<void> {
  await act(() => dynamicActivate(locale));
  expect(i18n.locale).toBe(locale);
}

async function openTimelineIn(locale: Locale): Promise<void> {
  await activate(locale);
  renderWithI18n(<Timeline />);
  await expect.poll(() => versionRow(CURRENT.version).badge).toBe(COPY[locale].current);
}

async function switchTo(locale: Locale): Promise<void> {
  await activate(locale);
  await expect.poll(panelTitle).toBe(COPY[locale].timeline);
}

async function openPreview(id: string): Promise<HTMLElement> {
  await clickFileVersionRow(id);
  return waitFor(() => {
    const found = screen
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${id}"]`);
    if (found === null) throw new Error(`no preview of ${id}`);
    return found;
  });
}

function previewName(preview: HTMLElement) {
  return {
    label: preview.getAttribute('aria-label'),
    heading: text(preview.querySelector(':scope > div > div > span')),
  };
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(async () => {
  listed = [...LISTED];
  listAnswer = 'listed';
  listRequests = 0;
  probeAnswer = 'served';
  probeRequests = 0;
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(async () => {
  cleanup();
  await act(() => dynamicActivate('en'));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

const TRANSITIONS = [
  {
    name: 'when the member’s Polish activates after the Timeline first renders in English',
    from: 'en',
    to: 'pl',
    toName: 'Polish',
  },
  {
    name: 'when the member’s French activates after the Timeline first renders in English',
    from: 'en',
    to: 'fr',
    toName: 'French',
  },
  {
    name: 'when the member switches from French to Polish with the Timeline open',
    from: 'fr',
    to: 'pl',
    toName: 'Polish',
  },
] as const satisfies readonly { name: string; from: Locale; to: Locale; toName: string }[];

describe('file Timeline rows follow the member’s language', () => {
  for (const transition of TRANSITIONS) {
    test(`rows already on screen ${transition.name} show its relative times, source labels and size units`, async () => {
      await openTimelineIn(transition.from);
      expect(wordsOnScreen()).toEqual(wordsIn(transition.from));

      await switchTo(transition.to);

      expect(wordsOnScreen()).toEqual(wordsIn(transition.to));
    });

    test(`rows already on screen ${transition.name} format their dates the ${transition.toName} way`, async () => {
      expectBrowserFormatsDatesDifferentlyFrom(transition.to);
      await openTimelineIn(transition.from);

      await switchTo(transition.to);

      expect(datesOnScreen()).toEqual(datesIn(transition.to));
    });
  }

  test('with Polish active before the Timeline opens, rows format their dates the Polish way rather than the browser’s', async () => {
    expectBrowserFormatsDatesDifferentlyFrom('pl');

    await openTimelineIn('pl');

    expect(datesOnScreen()).toEqual(datesIn('pl'));
  });

  test('a version preview names its version date the way the active language formats it, and follows a switch while it is open', async () => {
    expectBrowserFormatsDatesDifferentlyFrom('pl');
    expectBrowserFormatsDatesDifferentlyFrom('fr');
    await activate('pl');
    renderWithI18n(<TimelineBesideViewer panel="on screen" />);
    const preview = await openPreview(OLDEST.version);
    const inPolish = COPY.pl.versionFrom(absoluteTime('pl', OLDEST));
    expect(previewName(preview)).toEqual({ label: inPolish, heading: inPolish });

    await switchTo('fr');

    const inFrench = COPY.fr.versionFrom(absoluteTime('fr', OLDEST));
    expect(previewName(preview)).toEqual({ label: inFrench, heading: inFrench });
  });
});

const FAILURES = [
  { name: 'the server refuses the history request', answer: 'refused', copy: HISTORY_UNAVAILABLE },
  {
    name: 'the history request cannot reach the cloud',
    answer: 'unreachable',
    copy: NOT_AVAILABLE_OFFLINE,
  },
] as const satisfies readonly {
  name: string;
  answer: ListAnswer;
  copy: Record<StatusLocale, string>;
}[];

const RESTORE_REGIONS = [
  { panel: 'on screen', region: 'file-restore-status' },
  { panel: 'collapsed', region: 'file-version-preview-status' },
] as const satisfies readonly { panel: Panel; region: string }[];

describe('file Timeline status messages follow the member’s language', () => {
  for (const failure of FAILURES)
    test(`the message shown when ${failure.name} reads Polish once the member’s Polish activates`, async () => {
      listAnswer = failure.answer;
      await activate('en');
      renderWithI18n(<Timeline />);
      await expect.poll(failureText).toBe(failure.copy.en);

      await switchTo('pl');

      expect(failureText()).toBe(failure.copy.pl);
    });

  for (const { panel, region } of RESTORE_REGIONS)
    test(`the restore outcome in the ${region} region, after a restore with the panel ${panel}, reads Polish once the member switches to Polish`, async () => {
      listed = [
        version(versionIdOf('v2'), 60_000, { current: true }),
        version(versionIdOf('v1'), 3_600_000),
      ];
      await activate('en');
      const view = renderWithI18n(<TimelineBesideViewer panel="on screen" />);
      const preview = await openPreview(versionIdOf('v1'));
      const restore = await within(preview).findByTestId('file-version-restore');
      if (panel === 'collapsed') view.rerender(<TimelineBesideViewer panel="collapsed" />);
      await userEvent.click(restore);
      const dialog = await screen.findByRole('dialog');
      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await expect.poll(() => regionText(region), { timeout: 5_000 }).toBe(RESTORED.en);

      await switchTo('pl');

      expect(regionText(region)).toBe(RESTORED.pl);
    });

  test('a Timeline that could not reach the cloud reloads when the connection returns, after the member’s language changed while it was offline', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    expect(CONNECTIVITY_RETRY_AFTER_SWITCH_MS + RECONNECT_RETRY_SPACING_MS).toBeLessThan(
      FILE_HISTORY_POLL_BASE_MS,
    );
    listAnswer = 'unreachable';
    await activate('en');
    renderWithI18n(<Timeline />);
    await expect.poll(failureText).toBe(NOT_AVAILABLE_OFFLINE.en);
    expect(listRequests).toBe(1);
    await switchTo('pl');
    await vi.advanceTimersByTimeAsync(CONNECTIVITY_RETRY_AFTER_SWITCH_MS);
    await expect.poll(() => listRequests).toBe(2);

    listAnswer = 'listed';
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_SPACING_MS);

    await expect
      .poll(() => ({ requests: listRequests, current: versionRow(CURRENT.version).badge }))
      .toEqual({ requests: 3, current: COPY.pl.current });
  });
  test('a version preview that could not reach the cloud says so in Polish once Polish activates, and loads when the connection returns', async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(NOW);
    probeAnswer = 'unreachable';
    await activate('en');
    renderWithI18n(<TimelineBesideViewer panel="on screen" />);
    await expect.poll(() => versionRow(OLDEST.version).time).not.toBeNull();
    await clickFileVersionRow(OLDEST.version);
    const previewStatus = () =>
      text(
        document.querySelector(
          `[data-testid="viewer"] [data-file-version-preview="${OLDEST.version}"] p[role="status"]`,
        ),
      );
    await expect.poll(previewStatus).toBe(NOT_AVAILABLE_OFFLINE.en);
    const offlineProbes = probeRequests;

    await switchTo('pl');
    expect(previewStatus()).toBe(NOT_AVAILABLE_OFFLINE.pl);
    await vi.advanceTimersByTimeAsync(CONNECTIVITY_RETRY_AFTER_SWITCH_MS);
    await expect.poll(() => probeRequests).toBe(offlineProbes + 1);
    await expect.poll(previewStatus).toBe(NOT_AVAILABLE_OFFLINE.pl);

    probeAnswer = 'served';
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(RECONNECT_RETRY_SPACING_MS);

    await expect
      .poll(() => ({ probes: probeRequests, status: previewStatus() }))
      .toEqual({ probes: offlineProbes + 2, status: '' });
  });
});
