import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FileTimeline } from '@/components/FileTimeline';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const NOW = Date.UTC(2026, 9, 23, 20, 15, 30);
const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const OPEN_FOR_MS = 5 * MINUTE_MS;

function version(id: string, msAgo: number, current = false): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'archive.zip',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 658,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(NOW - msAgo).toISOString(),
    current,
    restoredFrom: null,
  };
}

const LISTED: readonly AssetVersion[] = [
  version('v4', 10_000, true),
  version('v3', 40_000),
  version('v2', 50_000),
  version('v1', 3 * HOUR_MS),
];

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

let listRequests = 0;

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  if (versions?.kind === 'list' && versions.assetId === assetIdOf(PATH)) {
    listRequests += 1;
    return Response.json({ items: LISTED, nextCursor: null });
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function shownTimes() {
  const timeIn = (selector: string) =>
    document.querySelector(`${selector} time`)?.textContent?.trim() ?? null;
  return {
    current: timeIn('[data-version="v4"]'),
    earlier: timeIn('[data-version="v3"]'),
    oldest: timeIn('[data-version="v1"]'),
  };
}

beforeEach(() => {
  listRequests = 0;
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
  });
  vi.setSystemTime(NOW);
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('file Timeline relative times', () => {
  test('rows that stay on screen while time passes show how long ago each version was made', async () => {
    renderWithI18n(
      <TooltipProvider>
        <FileTimeline path={PATH} onScreen />
      </TooltipProvider>,
    );
    await expect
      .poll(shownTimes)
      .toEqual({ current: 'now', earlier: 'now', oldest: '3 hours ago' });

    await vi.advanceTimersByTimeAsync(OPEN_FOR_MS);

    await expect.poll(() => listRequests).toBeGreaterThan(1);
    await expect
      .poll(shownTimes)
      .toEqual({ current: '5 minutes ago', earlier: '5 minutes ago', oldest: '3 hours ago' });
  });
});
