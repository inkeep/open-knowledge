import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import {
  brainApiQuery,
  localApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const FIRST_PAGE = 50;
const HOUR_MS = 3_600_000;
const OPENED_AT = Date.now();
const FRAMES_FOR_FOCUS_FIXUP = 3;

interface Gate {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

interface Outcome {
  readonly label: string;
  readonly versions: number;
  readonly olderPageFails: boolean;
  readonly ended: () => void;
}

let listed: AssetVersion[] = [];
let olderPageFails = false;
let heldOlderPage: (Gate & { readonly wait: () => Promise<void> }) | null = null;

function version(index: number): AssetVersion {
  const id = `v${index}`;
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'archive.zip',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(OPENED_AT - index * HOUR_MS).toISOString(),
    current: index === 0,
    restoredFrom: null,
  };
}

function versionsOf(count: number): AssetVersion[] {
  return Array.from({ length: count }, (_, index) => version(index));
}

function pageOf(query: URLSearchParams) {
  const cursor = query.get('cursor');
  const limit = Number(query.get('limit') ?? listed.length);
  const start =
    cursor === null ? 0 : listed.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = listed.slice(start, start + limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      start + limit < listed.length && last !== undefined ? `before-${last.version}` : null,
  };
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  if (versions?.kind === 'list' && versions.assetId === assetIdOf(PATH)) {
    const query = brainApiQuery(request);
    if (query.get('cursor') !== null) {
      await heldOlderPage?.wait();
      if (olderPageFails) return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    }
    return Response.json(pageOf(query));
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function holdOlderPage(): Gate {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  const release = () => {
    heldOlderPage = null;
    open();
  };
  heldOlderPage = {
    reached,
    release,
    wait: () => {
      reach();
      return opened;
    },
  };
  onTestFinished(release);
  return { reached, release };
}

function renderingFrames(count: number): Promise<void> {
  return new Promise((resolve) => {
    const step = (remaining: number) => {
      if (remaining === 0) resolve();
      else requestAnimationFrame(() => step(remaining - 1));
    };
    step(count);
  });
}

function timeline(): HTMLElement {
  return screen.getByTestId('timeline');
}

function versionRows(): HTMLElement[] {
  return screen.queryAllByTestId('file-version-row');
}

function showOlderButton(): HTMLElement | null {
  return screen.queryByRole('button', { name: 'Show older' });
}

function focusState() {
  const focused = document.activeElement;
  return {
    element: focused?.tagName ?? null,
    insideTimeline: focused !== null && focused !== document.body && timeline().contains(focused),
    focusVisible: focused?.matches(':focus-visible') ?? false,
  };
}

const ON_A_VISIBLY_FOCUSED_TIMELINE_CONTROL = {
  element: 'BUTTON',
  insideTimeline: true,
  focusVisible: true,
};

function renderTimeline() {
  renderWithI18n(
    <TooltipProvider>
      <div data-testid="timeline" className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </TooltipProvider>,
  );
}

async function pressShowOlderWithTheKeyboard(): Promise<void> {
  await waitFor(() => expect(versionRows()).toHaveLength(FIRST_PAGE));
  const lastRow = versionRows().at(-1);
  if (lastRow === undefined) throw new Error('no version row on the first page');
  lastRow.focus();
  await userEvent.keyboard('{Tab}');
  const button = showOlderButton();
  expect(document.activeElement).toBe(button);
  expect(button?.matches(':focus-visible')).toBe(true);
  await userEvent.keyboard('{Enter}');
}

async function startLoadingOlderVersions(outcome: Outcome): Promise<Gate> {
  listed = versionsOf(outcome.versions);
  olderPageFails = outcome.olderPageFails;
  renderTimeline();
  const olderPage = holdOlderPage();
  await pressShowOlderWithTheKeyboard();
  await olderPage.reached;
  await renderingFrames(FRAMES_FOR_FOCUS_FIXUP);
  expect(versionRows()).toHaveLength(FIRST_PAGE);
  return olderPage;
}

const OUTCOMES: readonly Outcome[] = [
  {
    label: 'more versions remain after the page',
    versions: FIRST_PAGE * 2 + 20,
    olderPageFails: false,
    ended: () => {
      expect(versionRows()).toHaveLength(FIRST_PAGE * 2);
      expect(showOlderButton()).not.toBeNull();
    },
  },
  {
    label: 'the page is the last one',
    versions: FIRST_PAGE + 10,
    olderPageFails: false,
    ended: () => {
      expect(versionRows()).toHaveLength(FIRST_PAGE + 10);
      expect(showOlderButton()).toBeNull();
    },
  },
  {
    label: 'the page fails to load',
    versions: FIRST_PAGE * 2 + 20,
    olderPageFails: true,
    ended: () => {
      expect(screen.getByText('History unavailable')).not.toBeNull();
      expect(versionRows()).toHaveLength(FIRST_PAGE);
      expect(showOlderButton()).not.toBeNull();
    },
  },
];

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  listed = [];
  olderPageFails = false;
  heldOlderPage = null;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
});

afterEach(() => {
  heldOlderPage?.release();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('keyboard focus when Show older is pressed with the keyboard in the file Timeline', () => {
  test(`a focused button that becomes disabled has lost focus to the page body ${FRAMES_FOR_FOCUS_FIXUP} rendering frames later, so the checks below read focus after the browser would have moved it`, async () => {
    const button = document.createElement('button');
    button.textContent = 'Probe';
    document.body.append(button);
    onTestFinished(() => button.remove());
    button.focus();
    expect(document.activeElement).toBe(button);

    button.disabled = true;
    await renderingFrames(FRAMES_FOR_FOCUS_FIXUP);

    expect(document.activeElement).toBe(document.body);
  });

  for (const outcome of OUTCOMES) {
    test(`when ${outcome.label}, focus stays on a visibly focused Timeline control while the page loads`, async () => {
      const olderPage = await startLoadingOlderVersions(outcome);

      expect(focusState()).toEqual(ON_A_VISIBLY_FOCUSED_TIMELINE_CONTROL);

      olderPage.release();
      await waitFor(outcome.ended);
    });

    test(`when ${outcome.label}, focus is on a visibly focused Timeline control once the load has ended`, async () => {
      const olderPage = await startLoadingOlderVersions(outcome);

      olderPage.release();
      await waitFor(outcome.ended);
      await renderingFrames(FRAMES_FOR_FOCUS_FIXUP);

      await expect
        .poll(focusState, { timeout: 5_000 })
        .toEqual(ON_A_VISIBLY_FOCUSED_TIMELINE_CONTROL);
    });
  }
});
