import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { commands, userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/letter.rtf';
const OPENED_AT = Date.now();
const PREVIEWED = versionIdOf('v1');
const PREVIEWED_DOWNLOAD = `/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/${PREVIEWED}/download`;
const LETTER_TEXT = '{\\rtf1\\ansi First letter}\n';

interface HeldVersion {
  readonly name: string;
  readonly contentType: string;
  readonly assetClass: string;
  readonly text: string;
}

const RTF_LETTER: HeldVersion = {
  name: 'letter.rtf',
  contentType: 'text/rtf',
  assetClass: 'rtf',
  text: LETTER_TEXT,
};

const ARCHIVE: HeldVersion = {
  name: 'letter.zip',
  contentType: 'application/zip',
  assetClass: 'zip',
  text: '',
};

const CLIP: HeldVersion = {
  name: 'letter.mp4',
  contentType: 'video/mp4',
  assetClass: 'mp4',
  text: '',
};

const EMPTY_IMAGE: HeldVersion = {
  name: 'letter.png',
  contentType: 'image/png',
  assetClass: 'png',
  text: '',
};

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

let held: HeldVersion = RTF_LETTER;
let probesRefused = 0;
let heldProbe: Promise<void> | null = null;

function entryOf(id: string, secondsAgo: number, current: boolean): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: held.name,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: held.text.length,
    contentType: held.contentType,
    assetClass: held.assetClass,
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(OPENED_AT - secondsAgo * 1000).toISOString(),
    current,
    restoredFrom: null,
  };
}

function listed(): readonly AssetVersion[] {
  return [entryOf(versionIdOf('v2'), 60, true), entryOf(PREVIEWED, 3600, false)];
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  if (versions?.kind === 'list' && versions.assetId === assetIdOf(PATH))
    return Response.json({ items: listed(), nextCursor: null });
  const url = new URL(request.url);
  if (url.pathname === PREVIEWED_DOWNLOAD) {
    if (request.method !== 'HEAD') return new Response(held.text, { status: 200 });
    await heldProbe;
    if (probesRefused > 0) {
      probesRefused -= 1;
      return new Response(null, { status: 503 });
    }
    return new Response(null, { status: 200 });
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function TimelineBesideViewer() {
  return (
    <TooltipProvider>
      <div data-testid="viewer" className="relative h-96">
        <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
      </div>
      <div className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </TooltipProvider>
  );
}

function previewElement(): HTMLElement | null {
  return screen
    .getByTestId('viewer')
    .querySelector<HTMLElement>(`[data-file-version-preview="${PREVIEWED}"]`);
}

async function openPreview(): Promise<HTMLElement> {
  await commands.servePathBytes({
    pathname: PREVIEWED_DOWNLOAD,
    contentType: held.contentType,
    body: held.text,
  });
  renderWithI18n(<TimelineBesideViewer />);
  await clickFileVersionRow(PREVIEWED);
  return waitFor(() => {
    const found = previewElement();
    if (found === null) throw new Error(`no preview of ${PREVIEWED}`);
    return found;
  });
}

async function activateByKeyboard(control: HTMLElement): Promise<void> {
  control.focus();
  expect(document.activeElement).toBe(control);
  await userEvent.keyboard('{Enter}');
}

function focusAfterTheSwap(preview: HTMLElement) {
  const focused = document.activeElement;
  return {
    insidePreview: focused !== null && preview.contains(focused),
    onPageBody: focused === document.body,
  };
}

async function expectEscapeToClose(): Promise<void> {
  await userEvent.keyboard('{Escape}');
  await waitFor(() => expect(previewElement()).toBeNull());
}

beforeEach(() => {
  held = RTF_LETTER;
  probesRefused = 0;
  heldProbe = null;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
});

afterEach(async () => {
  await commands.stopServingPathBytes();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('keyboard focus when a control inside a version preview is replaced', () => {
  test('choosing View as text keeps focus inside the preview once its text shows, and Escape still closes it', async () => {
    const preview = await openPreview();
    const viewAsText = await within(preview).findByRole('button', { name: 'View as text' });

    await activateByKeyboard(viewAsText);

    await waitFor(() =>
      expect(preview.querySelector('[data-text-viewer-state="loaded"]')).not.toBeNull(),
    );
    expect(viewAsText.isConnected).toBe(false);
    expect(focusAfterTheSwap(preview)).toEqual({ insidePreview: true, onPageBody: false });
    await expectEscapeToClose();
  });

  test('Retry on a version the service could not serve keeps focus inside the preview once the version shows, and Escape still closes it', async () => {
    held = ARCHIVE;
    probesRefused = 1;
    const preview = await openPreview();
    const retry = await within(preview).findByRole('button', { name: 'Retry' });

    await activateByKeyboard(retry);

    await waitFor(() =>
      expect(within(preview).getByTestId('file-version-download')).not.toBeNull(),
    );
    expect(retry.isConnected).toBe(false);
    expect(focusAfterTheSwap(preview)).toEqual({ insidePreview: true, onPageBody: false });
    await expectEscapeToClose();
  });

  test('Retry on a version that the service still cannot serve keeps focus inside the preview, and Escape still closes it', async () => {
    held = ARCHIVE;
    probesRefused = 2;
    const preview = await openPreview();
    const retry = await within(preview).findByRole('button', { name: 'Retry' });
    const { promise, resolve: answerProbe } = Promise.withResolvers<void>();
    heldProbe = promise;

    await activateByKeyboard(retry);
    await waitFor(() => expect(retry.isConnected).toBe(false));
    answerProbe();

    await waitFor(() => expect(probesRefused).toBe(0));
    const retryAgain = await within(preview).findByRole('button', { name: 'Retry' });
    expect(retryAgain).not.toBe(retry);
    expect(focusAfterTheSwap(preview)).toEqual({ insidePreview: true, onPageBody: false });
    await expectEscapeToClose();
  });

  test('Retry on a video version that fails to play again keeps focus inside the preview, and Escape still closes it', async () => {
    held = CLIP;
    const preview = await openPreview();
    const retry = await within(preview).findByRole('button', { name: 'Retry' }, { timeout: 5_000 });

    await activateByKeyboard(retry);

    const retryAgain = await within(preview).findByRole(
      'button',
      { name: 'Retry' },
      { timeout: 5_000 },
    );
    expect(retryAgain).not.toBe(retry);
    expect(preview.querySelector('video')).toBeNull();
    expect(focusAfterTheSwap(preview)).toEqual({ insidePreview: true, onPageBody: false });
    await expectEscapeToClose();
  });

  test('Retry on an image version that still cannot be displayed keeps focus inside the preview, and Escape still closes it', async () => {
    held = EMPTY_IMAGE;
    const preview = await openPreview();
    const retry = await within(preview).findByRole('button', { name: 'Retry' }, { timeout: 5_000 });
    expect(within(preview).queryByText("Image couldn't be displayed")).toBeNull();

    await activateByKeyboard(retry);

    const retryAgain = await within(preview).findByRole(
      'button',
      { name: 'Retry' },
      { timeout: 5_000 },
    );
    expect(retryAgain).not.toBe(retry);
    expect(focusAfterTheSwap(preview)).toEqual({ insidePreview: true, onPageBody: false });
    await expectEscapeToClose();
  });
});
