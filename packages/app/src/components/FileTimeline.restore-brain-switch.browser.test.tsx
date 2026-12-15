import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { FileViewerRegion } from '@/components/file-viewer-region';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const FIRST_BRAIN = 'brain-first';
const SECOND_BRAIN = 'brain-second';
const PATH = 'files/archive.zip';
const FILE_NAME = 'archive.zip';
const RESTORED_FROM = versionIdOf('brain-switch-v1');
const HEAD = versionIdOf('brain-switch-v2');

interface HeldLookup {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

let restoreRequests: string[] = [];
let listRequests: { readonly path: string; readonly cursor: string | null }[] = [];
let lookupsCut = 0;
let firstPageCursor: string | null = null;
let lookupCount = 0;
let lookupBodyHold: { readonly reach: () => void; readonly opened: Promise<void> } | null = null;
let lookupHold: { readonly reach: () => void; readonly opened: Promise<void> } | null = null;

function version(id: string, secondsAgo: number, current: boolean): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: assetIdOf(PATH),
    version: id,
    name: FILE_NAME,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(Date.now() - secondsAgo * 1000).toISOString(),
    current,
    restoredFrom: null,
  };
}

function abortedBy(signal: AbortSignal | null | undefined): Promise<never> {
  return new Promise((_, reject) => {
    if (signal?.aborted) reject(signal.reason);
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') {
    lookupCount += 1;
    const bodyHold = lookupBodyHold;
    if (bodyHold !== null) {
      lookupBodyHold = null;
      const answered = assetLookupAnswer(versions.path, assetIdOf(PATH));
      const text = await answered.text();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          bodyHold.reach();
          await bodyHold.opened;
          controller.enqueue(new TextEncoder().encode(text));
          controller.close();
        },
      });
      return new Response(body, { status: answered.status, headers: answered.headers });
    }
    const hold = lookupHold;
    if (hold !== null) {
      hold.reach();
      await Promise.race([hold.opened, abortedBy(init?.signal ?? request.signal)]).catch(
        (error: unknown) => {
          lookupsCut += 1;
          throw error;
        },
      );
    }
    return assetLookupAnswer(versions.path, assetIdOf(PATH));
  }
  if (versions?.kind === 'list') {
    const url = new URL(request.url);
    const cursor = url.searchParams.get('cursor');
    listRequests.push({ path: url.pathname, cursor });
    if (cursor !== null) return Response.json({ items: [], nextCursor: null });
    return Response.json({
      items: [version(HEAD, 60, true), version(RESTORED_FROM, 3600, false)],
      nextCursor: firstPageCursor,
    });
  }
  if (versions?.kind === 'restore') {
    restoreRequests.push(new URL(request.url).pathname);
    return Response.json({
      etag: version(RESTORED_FROM, 0, true).etag,
      version: versionIdOf('brain-switch-restore'),
      restoredAt: new Date().toISOString(),
    });
  }
  const { pathname } = new URL(request.url);
  if (pathname.startsWith(`/v1/brains/${FIRST_BRAIN}/assets/`) && pathname.endsWith('/download'))
    return new Response(null, { status: 200 });
  return new Response(null, { status: 404 });
}

function holdNextLookup(): HeldLookup {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  lookupHold = { reach, opened };
  const release = () => {
    lookupHold = null;
    open();
  };
  onTestFinished(release);
  return { reached, release };
}

function holdNextLookupBody(): HeldLookup {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  lookupBodyHold = { reach, opened };
  const release = () => {
    lookupBodyHold = null;
    open();
  };
  onTestFinished(release);
  return { reached, release };
}

function Timeline() {
  return (
    <TooltipProvider>
      <div data-testid="viewer" className="relative h-96">
        <FileVersionPreviewHost path={PATH}>
          <FileViewerRegion name={FILE_NAME}>{null}</FileViewerRegion>
        </FileVersionPreviewHost>
      </div>
      <div className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </TooltipProvider>
  );
}

async function openRestoreDialog(): Promise<HTMLElement> {
  renderWithI18n(<Timeline />);
  await clickFileVersionRow(RESTORED_FROM);
  const preview = await waitFor(() => {
    const found = screen
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${RESTORED_FROM}"]`);
    if (found === null) throw new Error(`no preview of ${RESTORED_FROM}`);
    return found;
  });
  await userEvent.click(await within(preview).findByTestId('file-version-restore'));
  return screen.findByRole('dialog');
}

function switchToBrain(brainId: string | null): void {
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', brainId === null ? '/' : `/projects/${brainId}/`);
  setBrowserBrainId(brainId);
}

function restorePathIn(brainId: string): string {
  return `/v1/brains/${brainId}/assets/${assetIdOf(PATH)}/versions/${RESTORED_FROM}/restore`;
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  restoreRequests = [];
  listRequests = [];
  lookupsCut = 0;
  firstPageCursor = null;
  lookupCount = 0;
  lookupBodyHold = null;
  lookupHold = null;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${FIRST_BRAIN}/`);
  setBrowserBrainId(FIRST_BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

interface Scenario {
  readonly name: string;
  readonly whileLookingUp: () => void;
  readonly restoresSent: readonly string[];
  readonly outcome: string;
}

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'the brain stays shown',
    whileLookingUp: () => undefined,
    restoresSent: [restorePathIn(FIRST_BRAIN)],
    outcome: 'sends one restore, to that brain',
  },
  {
    name: 'the person switches to another brain',
    whileLookingUp: () => switchToBrain(SECOND_BRAIN),
    restoresSent: [],
    outcome: 'sends no restore to either brain',
  },
  {
    name: 'the person leaves the brain and opens it again',
    whileLookingUp: () => {
      switchToBrain(null);
      switchToBrain(FIRST_BRAIN);
    },
    restoresSent: [],
    outcome: 'sends no restore',
  },
];

describe('a confirmed restore reaches only the brain it was confirmed in', () => {
  for (const scenario of SCENARIOS)
    test(`when ${scenario.name} while the file's path is being checked, the confirmed restore ${scenario.outcome}`, async () => {
      const dialog = await openRestoreDialog();
      const lookup = holdNextLookup();

      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
      await lookup.reached;
      scenario.whileLookingUp();
      lookup.release();

      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull(), {
        timeout: 5_000,
      });
      expect(restoreRequests).toEqual(scenario.restoresSent);
    });
});

function listRequestsIn(brainId: string): readonly { readonly cursor: string | null }[] {
  return listRequests
    .filter((request) => request.path.startsWith(`/v1/brains/${brainId}/`))
    .map(({ cursor }) => ({ cursor }));
}

test('when the person switches to another brain after the restore’s path check answered but before its body was read, the confirmed restore sends no restore to either brain', async () => {
  const dialog = await openRestoreDialog();
  const lookupsBeforeConfirm = lookupCount;
  const lookupBody = holdNextLookupBody();

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await lookupBody.reached;
  expect(lookupCount).toBe(lookupsBeforeConfirm + 1);
  expect(within(dialog).getByTestId('file-version-restore-confirm').ariaDisabled).toBe('true');
  switchToBrain(SECOND_BRAIN);
  lookupBody.release();

  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull(), {
    timeout: 5_000,
  });
  expect(restoreRequests).toEqual([]);
});

describe('a Timeline read reaches only the brain it started in', () => {
  test('Show older whose path check is still out when the person switches to another brain sends no page request to the newly shown brain', async () => {
    firstPageCursor = 'before-first-page';
    renderWithI18n(<Timeline />);
    const showOlder = await screen.findByRole('button', { name: 'Show older' });
    const lookup = holdNextLookup();

    await userEvent.click(showOlder);
    await lookup.reached;
    switchToBrain(SECOND_BRAIN);
    lookup.release();

    await expect
      .poll(() => lookupsCut > 0 || listRequestsIn(SECOND_BRAIN).length > 0, { timeout: 5_000 })
      .toBe(true);
    expect(listRequestsIn(SECOND_BRAIN)).toEqual([]);
  });

  test('Show older while the brain stays shown sends its page request to that brain', async () => {
    firstPageCursor = 'before-first-page';
    renderWithI18n(<Timeline />);
    const showOlder = await screen.findByRole('button', { name: 'Show older' });
    const lookup = holdNextLookup();

    await userEvent.click(showOlder);
    await lookup.reached;
    lookup.release();

    await expect
      .poll(() => listRequestsIn(FIRST_BRAIN), { timeout: 5_000 })
      .toContainEqual({ cursor: 'before-first-page' });
  });

  test('a poll whose path check is still out when the person switches to another brain sends no list request to the newly shown brain', async () => {
    const lookup = holdNextLookup();
    renderWithI18n(<Timeline />);

    await lookup.reached;
    switchToBrain(SECOND_BRAIN);
    lookup.release();

    await expect
      .poll(() => lookupsCut > 0 || listRequestsIn(SECOND_BRAIN).length > 0, { timeout: 5_000 })
      .toBe(true);
    expect(listRequestsIn(SECOND_BRAIN)).toEqual([]);
  });
});
