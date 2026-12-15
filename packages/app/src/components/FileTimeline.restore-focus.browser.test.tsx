import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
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
const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/[^/]+/download$`,
);
const EDITOR = writtenBy('principal-ada', 'Ada Lovelace');
const TEAMMATE = writtenBy('principal-bea', 'Bea Nakamura');
const AGENT = writtenBy('principal-ada', 'Ada Lovelace', 'Agent');
const BURST = 60;
const BURST_HEAD = versionIdOf(`b${BURST}`);
const OPENED_AT = Date.now();

type Outcome = 'restored' | 'changed' | 'unconfirmed';
type Ordering = 'while the dialog is closing' | 'after the dialog has closed';

interface Shape {
  readonly name: string;
  readonly versions: readonly AssetVersion[];
  readonly target: string;
}

interface Gate {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

function version(
  id: string,
  secondsAgo: number,
  overrides: Partial<AssetVersion> = {},
): AssetVersion {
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
    ...EDITOR,
    createdAt: new Date(OPENED_AT - secondsAgo * 1000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

const SECONDS_APART: Shape = {
  name: 'the version uploaded seconds before the current one by the same person',
  versions: [version(versionIdOf('v2'), 10, { current: true }), version(versionIdOf('v1'), 15)],
  target: versionIdOf('v1'),
};

const OLDEST_OF_THREE: Shape = {
  name: 'the oldest of three versions uploaded seconds apart by the same person',
  versions: [
    version(versionIdOf('v3'), 5, { current: true }),
    version(versionIdOf('v2'), 10),
    version(versionIdOf('v1'), 15),
  ],
  target: versionIdOf('v1'),
};

const FAR_APART: Shape = {
  name: 'a version uploaded an hour before the current one',
  versions: [version(versionIdOf('v2'), 60, { current: true }), version(versionIdOf('v1'), 3600)],
  target: versionIdOf('v1'),
};

function gate(): Gate & { readonly wait: () => Promise<void> } {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  return {
    reached,
    release: open,
    wait: () => {
      reach();
      return opened;
    },
  };
}

let listed: AssetVersion[] = [];
let outcome: Outcome = 'restored';
let heldLists: ReturnType<typeof gate> | null = null;
let answeredLists = 0;
let heldRestores: ReturnType<typeof gate> | null = null;
let restoreRequests = 0;

function notCurrent(entry: AssetVersion): AssetVersion {
  return { ...entry, current: false };
}

function agentWrites(count: number): AssetVersion[] {
  return Array.from({ length: count }, (_, index) =>
    version(versionIdOf(`b${count - index}`), index / 100, {
      source: 'agent',
      ...AGENT,
      current: index === 0,
    }),
  );
}

interface Burst {
  readonly writes: readonly AssetVersion[];
  readonly head: string;
}

const AGENT_BURST: Burst = { writes: agentWrites(BURST), head: BURST_HEAD };

const TEAMMATE_UPLOAD = versionIdOf('teammate-upload');

const TEAMMATE_UPLOAD_ON_AGENT_WRITES: Burst = {
  writes: [
    version(TEAMMATE_UPLOAD, 0, { ...TEAMMATE, current: true }),
    ...agentWrites(BURST - 1).map(notCurrent),
  ],
  head: TEAMMATE_UPLOAD,
};

function landBurst(writes: readonly AssetVersion[] = agentWrites(BURST)) {
  listed = [...writes, ...listed.map(notCurrent)];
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

function newHeadAfterRestore(): string {
  return outcome === 'changed' ? versionIdOf('teammate-save') : versionIdOf('restore');
}

function preconditionFailed(etag: string): Response {
  return publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
    type: 'urn:openknowledge:error:asset-precondition-failed',
    etag,
  });
}

function restoreAnswer(from: string, ifMatch: string): Response | Promise<Response> {
  const restoredFrom = listed.find((entry) => entry.version === from);
  if (restoredFrom === undefined) return publicApiError(404, 'NOT_FOUND', 'No version');
  const head = listed[0];
  if (head !== undefined && head.etag !== ifMatch) return preconditionFailed(head.etag);
  if (outcome === 'changed') {
    const teammateSave = version(versionIdOf('teammate-save'), 0, {
      ...TEAMMATE,
      current: true,
    });
    listed = [teammateSave, ...listed.map(notCurrent)];
    return preconditionFailed(teammateSave.etag);
  }
  const restored = version(versionIdOf('restore'), 0, {
    etag: restoredFrom.etag,
    source: 'restored',
    restoredFrom: from,
    current: true,
  });
  listed = [restored, ...listed.map(notCurrent)];
  if (outcome === 'unconfirmed') return Promise.reject(new TypeError('Failed to fetch'));
  return Response.json({
    etag: restored.etag,
    version: restored.version,
    restoredAt: restored.createdAt,
  });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const url = new URL(request.url);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  const ofFile = versions !== null && versions.assetId === assetIdOf(PATH);
  if (ofFile && versions.kind === 'list') {
    const hold = heldLists;
    if (hold !== null) await hold.wait();
    answeredLists += 1;
    return Response.json(pageOf(brainApiQuery(request)));
  }
  if (ofFile && versions.kind === 'restore') {
    restoreRequests += 1;
    const { ifMatch } = (await request.json()) as { ifMatch: string };
    const hold = heldRestores;
    if (hold !== null) await hold.wait();
    return restoreAnswer(versions.version, ifMatch);
  }
  if (VERSION_DOWNLOAD.test(url.pathname) || url.pathname === `/v1/brains/${BRAIN}/assets/download`)
    return new Response(null, { status: 200 });
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function holdLists(): Gate {
  const hold = gate();
  heldLists = hold;
  return {
    reached: hold.reached,
    release: () => {
      heldLists = null;
      hold.release();
    },
  };
}

function holdDialogExit(): Gate & { readonly heldAnimations: () => number } {
  const held: Animation[] = [];
  let observer: MutationObserver | null = null;
  const reached = new Promise<void>((resolve) => {
    observer = new MutationObserver(() => {
      const closing = document.querySelector<HTMLElement>('[role="dialog"][data-closed]');
      if (closing === null) return;
      observer?.disconnect();
      for (const animation of closing.getAnimations({ subtree: true })) {
        animation.pause();
        held.push(animation);
      }
      resolve();
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ['data-closed'],
      subtree: true,
    });
  });
  onTestFinished(() => {
    observer?.disconnect();
    for (const animation of held) animation.finish();
  });
  return {
    reached,
    heldAnimations: () => held.length,
    release: () => {
      for (const animation of held) animation.finish();
    },
  };
}

async function emulateReducedMotion(): Promise<void> {
  onTestFinished(async () => {
    await cdp().send('Emulation.setEmulatedMedia', { features: [] });
  });
  await cdp().send('Emulation.setEmulatedMedia', {
    features: [{ name: 'prefers-reduced-motion', value: 'reduce' }],
  });
  expect(matchMedia('(prefers-reduced-motion: reduce)').matches).toBe(true);
}

function afterTimersAlreadyScheduled(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function rowButton(versionId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    `[data-version="${versionId}"] [data-testid="file-version-row"]`,
  );
}

function currentVersion(): string | null {
  const badge = screen
    .queryAllByText('Current')
    .find((element) => element.closest('[data-version]') !== null);
  return badge?.closest('[data-version]')?.getAttribute('data-version') ?? null;
}

function focusedElement() {
  const element = document.activeElement;
  return {
    element: element?.tagName ?? null,
    testId: element?.getAttribute('data-testid') ?? null,
    version: element?.closest('[data-version]')?.getAttribute('data-version') ?? null,
  };
}

function renderTimeline() {
  renderWithI18n(
    <TooltipProvider>
      <div data-testid="viewer" className="relative h-96">
        <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
      </div>
      <div className="h-[32rem]">
        <FileTimeline path={PATH} onScreen />
      </div>
    </TooltipProvider>,
  );
}

async function openRestoreDialog(target: string): Promise<HTMLElement> {
  await waitFor(() => expect(currentVersion()).not.toBeNull());
  await clickFileVersionRow(target);
  return restoreFromPreview(target);
}

async function restoreFromPreview(target: string): Promise<HTMLElement> {
  const preview = await waitFor(() => {
    const found = screen
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${target}"]`);
    if (found === null) throw new Error(`no preview of ${target}`);
    return found;
  });
  await userEvent.click(await within(preview).findByTestId('file-version-restore'));
  return screen.findByRole('dialog');
}

async function confirmWithRelistWhileTheDialogCloses(
  dialog: HTMLElement,
  head = newHeadAfterRestore(),
  lists: Gate | null = null,
): Promise<void> {
  const exit = holdDialogExit();
  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await exit.reached;
  expect(exit.heldAnimations()).toBeGreaterThan(0);
  lists?.release();
  await waitFor(() => expect(currentVersion()).toBe(head));
  expect(screen.queryByRole('dialog')).not.toBeNull();
  exit.release();
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
}

async function confirmAndCloseBeforeTheRelist(dialog: HTMLElement, lists: Gate): Promise<void> {
  await emulateReducedMotion();
  const listedBefore = answeredLists;
  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await lists.reached;
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(answeredLists).toBe(listedBefore);
  await afterTimersAlreadyScheduled();
}

async function confirmAndRelist(
  dialog: HTMLElement,
  lists: Gate,
  ordering: Ordering,
  head: string,
): Promise<void> {
  if (ordering === 'while the dialog is closing') {
    await confirmWithRelistWhileTheDialogCloses(dialog, head, lists);
    return;
  }
  await confirmAndCloseBeforeTheRelist(dialog, lists);
  lists.release();
  await waitFor(() => expect(currentVersion()).toBe(head));
}

function holdListsForThisTest(): Gate {
  const lists = holdLists();
  onTestFinished(() => lists.release());
  return lists;
}

async function confirmWithRelistAfterTheDialogClosed(
  dialog: HTMLElement,
  target: string,
): Promise<void> {
  await emulateReducedMotion();
  const lists = holdLists();
  onTestFinished(() => lists.release());
  const listedBefore = answeredLists;
  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await lists.reached;
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(answeredLists).toBe(listedBefore);
  expect(rowButton(target)).not.toBeNull();
  await afterTimersAlreadyScheduled();
  lists.release();
  await waitFor(() => expect(currentVersion()).toBe(newHeadAfterRestore()));
}

const STATUS: Record<Outcome, string> = {
  restored:
    'Restored. Others see it when their view refreshes; synced folders update on their next sync.',
  changed: 'This file changed since you opened its history',
  unconfirmed: 'Couldn’t confirm the restore. The list shows the file’s current version.',
};

async function restoreAndSettle(shape: Shape, ordering: Ordering): Promise<void> {
  listed = [...shape.versions];
  renderTimeline();
  const dialog = await openRestoreDialog(shape.target);
  if (ordering === 'while the dialog is closing')
    await confirmWithRelistWhileTheDialogCloses(dialog);
  else await confirmWithRelistAfterTheDialogClosed(dialog, shape.target);
  await expect
    .poll(() => screen.getByTestId('file-restore-status').textContent, { timeout: 5_000 })
    .toBe(STATUS[outcome]);
}

async function refuseAfterABurstLandsWhileTheDialogIsOpen(
  ordering: Ordering,
  burst: Burst = AGENT_BURST,
): Promise<void> {
  listed = [...SECONDS_APART.versions];
  renderTimeline();
  const dialog = await openRestoreDialog(SECONDS_APART.target);
  const lists = holdListsForThisTest();
  landBurst(burst.writes);
  await confirmAndRelist(dialog, lists, ordering, burst.head);
  await expect
    .poll(() => screen.getByTestId('file-restore-status').textContent, { timeout: 5_000 })
    .toBe(STATUS.changed);
  expect(rowButton(SECONDS_APART.target)).toBeNull();
}

function focusOnRow(versionId: string) {
  return { element: 'BUTTON', testId: 'file-version-row', version: versionId };
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  listed = [];
  outcome = 'restored';
  heldLists = null;
  answeredLists = 0;
  heldRestores = null;
  restoreRequests = 0;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  heldLists?.release();
  heldRestores?.release();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('restoring an older version of a file for each brain role', () => {
  test.each([
    { role: 'viewer', restores: 0 },
    { role: 'editor', restores: 1 },
  ] as const)(
    'a Brain $role previewing an older version sees $restores Restore buttons',
    async ({ role, restores }) => {
      bindBrowserBrainPrincipal(brainPrincipalFor(role));
      listed = [...FAR_APART.versions];
      renderTimeline();
      await waitFor(() => expect(currentVersion()).not.toBeNull());

      await clickFileVersionRow(FAR_APART.target);

      const preview = await waitFor(() => {
        const found = screen
          .getByTestId('viewer')
          .querySelector<HTMLElement>(`[data-file-version-preview="${FAR_APART.target}"]`);
        if (found === null) throw new Error('no preview');
        return found;
      });
      await within(preview).findByTestId('file-version-download');
      expect(within(preview).queryAllByTestId('file-version-restore')).toHaveLength(restores);
    },
  );
});

describe('keyboard focus after a restore confirmed in the file Timeline', () => {
  const OUTCOMES: readonly { readonly outcome: Outcome; readonly label: string }[] = [
    { outcome: 'restored', label: 'the restore succeeds' },
    { outcome: 'changed', label: 'the restore is refused because a teammate changed the file' },
    {
      outcome: 'unconfirmed',
      label: 'the restore applied but its answer never arrived',
    },
  ];
  const ORDERINGS: readonly Ordering[] = [
    'while the dialog is closing',
    'after the dialog has closed',
  ];
  const SHAPES: readonly Shape[] = [SECONDS_APART, OLDEST_OF_THREE];

  for (const { outcome: answered, label } of OUTCOMES)
    for (const ordering of ORDERINGS)
      for (const shape of SHAPES)
        test(`when ${label}, restoring ${shape.name}, and the list refreshes ${ordering}, focus ends on that version’s row`, async () => {
          outcome = answered;

          await restoreAndSettle(shape, ordering);

          await expect
            .poll(focusedElement, { timeout: 5_000 })
            .toEqual({ element: 'BUTTON', testId: 'file-version-row', version: shape.target });
          expect(rowButton(shape.target)?.checkVisibility()).toBe(true);
        });

  test('when the restored version was uploaded an hour before the current one, focus returns to that row', async () => {
    await restoreAndSettle(FAR_APART, 'while the dialog is closing');

    await expect
      .poll(focusedElement, { timeout: 5_000 })
      .toEqual({ element: 'BUTTON', testId: 'file-version-row', version: FAR_APART.target });
  });

  for (const ordering of ORDERINGS)
    test(`when ${BURST} versions land while the dialog is open, so the restore is refused because the file changed, and the list refreshes ${ordering}, focus ends on the Current row`, async () => {
      await refuseAfterABurstLandsWhileTheDialogIsOpen(ordering);

      await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(BURST_HEAD));
      expect(currentVersion()).toBe(BURST_HEAD);
      expect(rowButton(BURST_HEAD)?.checkVisibility()).toBe(true);
    });

  for (const ordering of ORDERINGS)
    test(`when the restore succeeds from the preview kept open after ${BURST} newer versions replaced the list, and the list refreshes ${ordering}, focus ends on the Current row`, async () => {
      await refuseAfterABurstLandsWhileTheDialogIsOpen('while the dialog is closing');
      const dialog = await restoreFromPreview(SECONDS_APART.target);

      await confirmAndRelist(dialog, holdListsForThisTest(), ordering, versionIdOf('restore'));

      await expect
        .poll(() => screen.getByTestId('file-restore-status').textContent, { timeout: 5_000 })
        .toBe(STATUS.restored);
      expect(rowButton(SECONDS_APART.target)).toBeNull();
      await expect
        .poll(focusedElement, { timeout: 5_000 })
        .toEqual(focusOnRow(versionIdOf('restore')));
      expect(currentVersion()).toBe(versionIdOf('restore'));
      expect(rowButton(versionIdOf('restore'))?.checkVisibility()).toBe(true);
    });

  test(`when the restore succeeds from the preview kept open after ${BURST} newer versions replaced the list, the newest of them a teammate’s upload, and the list refreshes after the dialog has closed, focus ends on the new Current row`, async () => {
    await refuseAfterABurstLandsWhileTheDialogIsOpen(
      'while the dialog is closing',
      TEAMMATE_UPLOAD_ON_AGENT_WRITES,
    );
    const dialog = await restoreFromPreview(SECONDS_APART.target);
    const lists = holdListsForThisTest();
    await confirmAndCloseBeforeTheRelist(dialog, lists);
    const oldHead = rowButton(TEAMMATE_UPLOAD);
    if (oldHead === null) throw new Error(`no row for ${TEAMMATE_UPLOAD}`);
    expect(within(oldHead).queryByText('Current')).not.toBeNull();

    lists.release();
    await waitFor(() => expect(currentVersion()).toBe(versionIdOf('restore')));

    expect(screen.getByTestId('file-restore-status').textContent).toBe(STATUS.restored);
    expect(rowButton(SECONDS_APART.target)).toBeNull();
    expect(rowButton(TEAMMATE_UPLOAD)).toBe(oldHead);
    expect(oldHead.isConnected).toBe(true);
    expect(within(oldHead).queryByText('Current')).toBeNull();
    await expect
      .poll(focusedElement, { timeout: 5_000 })
      .toEqual(focusOnRow(versionIdOf('restore')));
    expect(currentVersion()).toBe(versionIdOf('restore'));
    expect(rowButton(versionIdOf('restore'))?.checkVisibility()).toBe(true);
  });

  test('when focus moves to another row before the list refreshes, focus stays on that row', async () => {
    listed = [...FAR_APART.versions];
    renderTimeline();
    const dialog = await openRestoreDialog(FAR_APART.target);
    const lists = holdListsForThisTest();
    await confirmAndCloseBeforeTheRelist(dialog, lists);
    await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(FAR_APART.target));
    await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
    await expect.poll(focusedElement).toEqual(focusOnRow(versionIdOf('v2')));

    lists.release();
    await waitFor(() => expect(currentVersion()).toBe(versionIdOf('restore')));
    await afterTimersAlreadyScheduled();

    expect(focusedElement()).toEqual(focusOnRow(versionIdOf('v2')));
  });
});

describe('keyboard focus while a restore confirmed in the file Timeline is answering', () => {
  test('Restore pressed with Enter keeps focus inside the dialog until the answer arrives, and a second Enter restores nothing more', async () => {
    listed = [...FAR_APART.versions];
    renderTimeline();
    const dialog = await openRestoreDialog(FAR_APART.target);
    const restores = gate();
    heldRestores = restores;
    const confirm = within(dialog).getByTestId('file-version-restore-confirm');
    confirm.focus();

    await userEvent.keyboard('{Enter}');
    await restores.reached;
    await expect.poll(() => confirm.matches('[aria-disabled="true"], :disabled')).toBe(true);
    const focusWhileAnswering = document.activeElement;
    await userEvent.keyboard('{Enter}');
    const requestsWhileAnswering = restoreRequests;
    restores.release();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(focusWhileAnswering).toBe(confirm);
    expect(requestsWhileAnswering).toBe(1);
    await waitFor(() => expect(currentVersion()).toBe(versionIdOf('restore')));
    expect(restoreRequests).toBe(1);
  });
});

describe('the restore dialog’s close button in the file Timeline', () => {
  test('the corner close button stays out of the dialog from a confirmed restore through its exit', async () => {
    listed = [...FAR_APART.versions];
    renderTimeline();
    const dialog = await openRestoreDialog(FAR_APART.target);
    expect(dialog.querySelector('[data-slot="dialog-close"]')).not.toBeNull();
    const exit = holdDialogExit();

    await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
    await exit.reached;
    expect(exit.heldAnimations()).toBeGreaterThan(0);
    const closing = document.querySelector<HTMLElement>('[role="dialog"][data-closed]');
    const closeDuringExit = closing?.querySelector('[data-slot="dialog-close"]') ?? null;
    exit.release();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(closing).not.toBeNull();
    expect(closeDuringExit).toBeNull();
  });
});

describe('keyboard focus when the restore dialog is cancelled in the file Timeline', () => {
  test(`when the dialog was opened from the preview kept open after ${BURST} newer versions replaced the list, focus ends on the Current row`, async () => {
    await refuseAfterABurstLandsWhileTheDialogIsOpen('while the dialog is closing');
    const dialog = await restoreFromPreview(SECONDS_APART.target);

    await userEvent.click(within(dialog).getByTestId('file-version-restore-cancel'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(focusOnRow(BURST_HEAD));
    expect(currentVersion()).toBe(BURST_HEAD);
    expect(rowButton(BURST_HEAD)?.checkVisibility()).toBe(true);
  });
});
