import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { FILE_HISTORY_POLL_BASE_MS, FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { FileViewerRegion } from '@/components/file-viewer-region';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { toast } from '@/lib/toast';
import {
  assetIdOf,
  assetLookupAnswer,
  assetRestoreAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const FILE_NAME = 'archive.zip';
const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/[^/]+/download$`,
);
const OWNER = writtenBy('principal-ada', 'Ada Lovelace');
const TEAMMATE = writtenBy('principal-bea', 'Bea Nakamura');
const OPENED_AT = Date.now();
const RESTORED_FROM = versionIdOf('v1');

type Answer =
  | 'restored'
  | 'unchanged'
  | 'without version'
  | 'without etag'
  | 'changed'
  | 'editor-needed'
  | 'editor-needed-in-read-only'
  | 'workspace-read-only'
  | 'project-open-failed'
  | 'unreadable'
  | 'unconfirmed'
  | 'committed';
type Panel = 'on screen' | 'collapsed';
type OutcomeRegion = 'file-restore-status' | 'file-version-preview-status';
type Motion = 'default motion' | 'reduced motion';

interface FocusTarget {
  readonly testId: string | null;
  readonly version: string | null;
}

interface Scenario {
  readonly name: string;
  readonly answer: Answer;
  readonly panel: Panel;
  readonly region: OutcomeRegion;
  readonly copy: string;
  readonly headAfter: string;
  readonly focusTarget: FocusTarget;
  readonly focusTargetName: string;
}

const RESTORED_COPY =
  'Restored. Others see it when their view refreshes; synced folders update on their next sync.';
const CHANGED_COPY = 'This file changed since you opened its history';
const DELETED_COPY = 'This file was deleted, so its versions can’t be restored.';
const EDITOR_NEEDED_COPY =
  'Only editors can restore a version. Ask a brain Owner or Editor for edit access.';
const WORKSPACE_READ_ONLY_COPY = 'This workspace is read-only until a workspace owner subscribes.';

const CHECKING_COPY = 'Couldn’t confirm the restore. Checking the file’s current version…';

interface LostAnswerScenario {
  readonly name: string;
  readonly panel: Panel;
  readonly region: OutcomeRegion;
  readonly copyAfterRelist: string;
}

const LOST_ANSWER_SCENARIOS: readonly LostAnswerScenario[] = [
  {
    name: 'a restore that applied but whose answer was lost, with the panel on screen',
    panel: 'on screen',
    region: 'file-restore-status',
    copyAfterRelist: 'Couldn’t confirm the restore. The list shows the file’s current version.',
  },
  {
    name: 'a restore that applied but whose answer was lost, with the panel collapsed',
    panel: 'collapsed',
    region: 'file-version-preview-status',
    copyAfterRelist: 'Couldn’t confirm the restore, but the file now holds this version.',
  },
];

const RESTORED_FROM_ROW: FocusTarget = { testId: 'file-version-row', version: RESTORED_FROM };
const PREVIEW_RESTORE: FocusTarget = { testId: 'file-version-restore', version: RESTORED_FROM };

const SCENARIOS: readonly Scenario[] = [
  {
    name: 'a restore that succeeds with the panel on screen',
    answer: 'restored',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: RESTORED_COPY,
    headAfter: versionIdOf('restore'),
    focusTarget: RESTORED_FROM_ROW,
    focusTargetName: 'the restored-from row',
  },
  {
    name: 'a restore refused because a teammate changed the file, with the panel on screen',
    answer: 'changed',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: CHANGED_COPY,
    headAfter: versionIdOf('teammate-save'),
    focusTarget: RESTORED_FROM_ROW,
    focusTargetName: 'the row of the version it named',
  },
  {
    name: 'a restore refused because only editors can restore, with the panel on screen',
    answer: 'editor-needed',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: EDITOR_NEEDED_COPY,
    headAfter: versionIdOf('v2'),
    focusTarget: RESTORED_FROM_ROW,
    focusTargetName: 'the row of the version it named',
  },
  {
    name: 'a restore refused because only editors can restore while the workspace is also read-only, with the panel on screen',
    answer: 'editor-needed-in-read-only',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: EDITOR_NEEDED_COPY,
    headAfter: versionIdOf('v2'),
    focusTarget: RESTORED_FROM_ROW,
    focusTargetName: 'the row of the version it named',
  },
  {
    name: 'a restore refused because the workspace is read-only, with the panel on screen',
    answer: 'workspace-read-only',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: WORKSPACE_READ_ONLY_COPY,
    headAfter: versionIdOf('v2'),
    focusTarget: RESTORED_FROM_ROW,
    focusTargetName: 'the row of the version it named',
  },
  {
    name: 'a restore that succeeds with the panel collapsed',
    answer: 'restored',
    panel: 'collapsed',
    region: 'file-version-preview-status',
    copy: RESTORED_COPY,
    headAfter: versionIdOf('restore'),
    focusTarget: PREVIEW_RESTORE,
    focusTargetName: 'the preview’s Restore button',
  },
  {
    name: 'a restore refused because only editors can restore, with the panel collapsed',
    answer: 'editor-needed',
    panel: 'collapsed',
    region: 'file-version-preview-status',
    copy: EDITOR_NEEDED_COPY,
    headAfter: versionIdOf('v2'),
    focusTarget: PREVIEW_RESTORE,
    focusTargetName: 'the preview’s Restore button',
  },
];

function version(
  id: string,
  secondsAgo: number,
  overrides: Partial<AssetVersion> = {},
): AssetVersion {
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: FILE_NAME,
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...OWNER,
    createdAt: new Date(OPENED_AT - secondsAgo * 1000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

function notCurrent(entry: AssetVersion): AssetVersion {
  return { ...entry, current: false };
}

const MOVED_IN_FILE = assetIdOf('files/moved-in.zip');
const MOVED_IN_HEAD = version(versionIdOf('moved-in'), 0, { ...TEAMMATE, current: true });

interface PathChangedScenario {
  readonly atPath: 'no file' | 'another file';
  readonly panel: Panel;
  readonly region: OutcomeRegion;
  readonly copy: string;
  readonly headAfter: string | null;
  readonly timelineFailure: string;
  readonly previewKept: boolean;
}

const PATH_CHANGED_SCENARIOS: readonly PathChangedScenario[] = [
  {
    atPath: 'no file',
    panel: 'collapsed',
    region: 'file-version-preview-status',
    copy: DELETED_COPY,
    headAfter: null,
    timelineFailure: 'History unavailable',
    previewKept: true,
  },
  {
    atPath: 'another file',
    panel: 'collapsed',
    region: 'file-version-preview-status',
    copy: CHANGED_COPY,
    headAfter: MOVED_IN_HEAD.version,
    timelineFailure: '',
    previewKept: true,
  },
  {
    atPath: 'no file',
    panel: 'on screen',
    region: 'file-restore-status',
    copy: DELETED_COPY,
    headAfter: null,
    timelineFailure: 'History unavailable',
    previewKept: false,
  },
];

let listed: AssetVersion[] = [];
let restoreAnswer: Answer = 'restored';
let heldLists: { readonly reach: () => void; readonly opened: Promise<void> } | null = null;
let lookupsReachable = true;
let fileAtPath: string | null = assetIdOf(PATH);
let fileAtPathOnceRestoreSent: string | null | undefined;
let restoresSent = 0;
let movedInHead = MOVED_IN_HEAD;
let listsFail = false;
let listAttempts = 0;

function answerRestore(from: string): Response | Promise<Response> {
  const source = listed.find((entry) => entry.version === from);
  if (source === undefined)
    return publicApiError(404, 'NOT_FOUND', 'No version', { resource: 'version' });
  if (restoreAnswer === 'editor-needed')
    return publicApiError(403, 'INSUFFICIENT_ROLE', 'Forbidden', {
      permission: 'can_edit',
      reasons: ['insufficient_role'],
    });
  if (restoreAnswer === 'editor-needed-in-read-only')
    return publicApiError(403, 'INSUFFICIENT_ROLE', 'Forbidden', {
      permission: 'can_edit',
      reasons: ['insufficient_role', 'workspace_read_only'],
    });
  if (restoreAnswer === 'workspace-read-only')
    return publicApiError(
      409,
      'WORKSPACE_READ_ONLY',
      'This workspace is read-only until a workspace owner subscribes in Billing.',
      { permission: 'can_edit', reasons: ['workspace_read_only'] },
    );
  if (restoreAnswer === 'project-open-failed')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Project failed to open', {
      reason: 'unavailable',
      type: 'urn:openknowledge:error:brain-open-failed',
    });
  if (restoreAnswer === 'unreadable')
    return publicApiError(
      410,
      'VERSION_UNREADABLE',
      'The bytes of this version are no longer stored',
    );
  if (restoreAnswer === 'changed') {
    const teammateSave = version(versionIdOf('teammate-save'), 0, {
      ...TEAMMATE,
      current: true,
    });
    listed = [teammateSave, ...listed.map(notCurrent)];
    return publicApiError(412, 'PRECONDITION_FAILED', 'Precondition failed', {
      type: 'urn:openknowledge:error:asset-precondition-failed',
      etag: teammateSave.etag,
    });
  }
  if (restoreAnswer === 'unchanged') {
    const head = listed[0];
    if (head === undefined) throw new Error('no current version to answer an unchanged restore');
    return assetRestoreAnswer(PATH, { version: null, etag: head.etag });
  }
  const restored = version(versionIdOf('restore'), 0, {
    etag: source.etag,
    source: 'restored',
    restoredFrom: from,
    current: true,
  });
  listed = [restored, ...listed.map(notCurrent)];
  if (restoreAnswer === 'unconfirmed') return Promise.reject(new TypeError('Failed to fetch'));
  if (restoreAnswer === 'committed')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Restored, but the asset could not be read', {
      committed: true,
    });
  if (restoreAnswer === 'without version') return Response.json({ etag: restored.etag });
  if (restoreAnswer === 'without etag') return Response.json({ version: restored.version });
  return assetRestoreAnswer(PATH, { version: restored.version, etag: restored.etag });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') {
    if (!lookupsReachable) return Promise.reject(new TypeError('Failed to fetch'));
    return fileAtPath === null
      ? publicApiError(404, 'NOT_FOUND', 'Asset not found.', {
          type: 'urn:openknowledge:error:asset-not-found',
        })
      : assetLookupAnswer(versions.path, fileAtPath);
  }
  if (versions?.kind === 'list' && versions.assetId === MOVED_IN_FILE)
    return Response.json({ items: [movedInHead], nextCursor: null });
  const ofFile = versions !== null && versions.assetId === assetIdOf(PATH);
  if (ofFile && versions.kind === 'list') {
    listAttempts += 1;
    if (listsFail) return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    const hold = heldLists;
    if (hold !== null) {
      hold.reach();
      await hold.opened;
    }
    return Response.json({ items: listed, nextCursor: null });
  }
  if (ofFile && versions.kind === 'restore') {
    restoresSent += 1;
    const restoreAnswered = answerRestore(versions.version);
    if (fileAtPathOnceRestoreSent !== undefined) fileAtPath = fileAtPathOnceRestoreSent;
    return restoreAnswered;
  }
  const { pathname } = new URL(request.url);
  if (VERSION_DOWNLOAD.test(pathname) || pathname === `/v1/brains/${BRAIN}/assets/download`)
    return new Response(null, { status: 200 });
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

interface DomNode {
  readonly backendNodeId: number;
  readonly attributes?: readonly string[];
  readonly children?: readonly DomNode[];
  readonly contentDocument?: DomNode;
  readonly shadowRoots?: readonly DomNode[];
}

interface AxNode {
  readonly nodeId: string;
  readonly ignored: boolean;
  readonly parentId?: string;
  readonly backendDOMNodeId?: number;
  readonly name?: { readonly value?: unknown };
}

interface RegionInAccessibilityTree {
  readonly domText: string;
  readonly exposedText: string | null;
}

function nodeWithTestId(node: DomNode, testId: string): DomNode | null {
  const attributes = node.attributes ?? [];
  for (let index = 0; index < attributes.length; index += 2)
    if (attributes[index] === 'data-testid' && attributes[index + 1] === testId) return node;
  const nested = [
    ...(node.children ?? []),
    ...(node.contentDocument === undefined ? [] : [node.contentDocument]),
    ...(node.shadowRoots ?? []),
  ];
  for (const child of nested) {
    const found = nodeWithTestId(child, testId);
    if (found !== null) return found;
  }
  return null;
}

function regionText(region: OutcomeRegion): string | null {
  return document.querySelector(`[data-testid="${region}"]`)?.textContent ?? null;
}

async function regionInAccessibilityTree(
  region: OutcomeRegion,
): Promise<RegionInAccessibilityTree> {
  const session = cdp();
  const { root } = (await session.send('DOM.getDocument', { depth: -1, pierce: true })) as {
    readonly root: DomNode;
  };
  const element = nodeWithTestId(root, region);
  if (element === null) throw new Error(`the browser reports no ${region} element`);
  const { nodes } = (await session.send('Accessibility.getPartialAXTree', {
    backendNodeId: element.backendNodeId,
    fetchRelatives: true,
  })) as { readonly nodes: readonly AxNode[] };
  const node = nodes.find((candidate) => candidate.backendDOMNodeId === element.backendNodeId);
  if (node === undefined) throw new Error(`the accessibility tree has no node for ${region}`);
  const domText = regionText(region) ?? '';
  if (node.ignored) return { domText, exposedText: null };
  const exposedText = nodes
    .filter((child) => child.parentId === node.nodeId && !child.ignored)
    .map((child) => (typeof child.name?.value === 'string' ? child.name.value : ''))
    .join('');
  return { domText, exposedText };
}

interface Gate {
  readonly reached: Promise<void>;
  readonly release: () => void;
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

function holdLists(): Gate {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  heldLists = { reach, opened };
  const release = () => {
    heldLists = null;
    open();
  };
  onTestFinished(release);
  return { reached, release };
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

function afterNextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

interface FocusMove {
  readonly to: string;
  readonly regionHeldOutcome: boolean;
}

function describeFocusTarget(target: EventTarget | null): string {
  if (!(target instanceof Element)) return 'the page';
  const testId = target.getAttribute('data-testid');
  const label = target.getAttribute('aria-label');
  const versionId =
    target.closest('[data-version]')?.getAttribute('data-version') ??
    target.closest('[data-file-version-preview]')?.getAttribute('data-file-version-preview');
  return [target.tagName.toLowerCase(), testId, label, versionId].filter(Boolean).join(' ');
}

function recordFocusMoves(region: OutcomeRegion, copy: string): () => readonly FocusMove[] {
  const moves: FocusMove[] = [];
  const regionHeldOutcome = () => regionText(region) === copy;
  const onFocusIn = (event: FocusEvent) => {
    moves.push({ to: describeFocusTarget(event.target), regionHeldOutcome: regionHeldOutcome() });
  };
  const onFocusOut = (event: FocusEvent) => {
    if (event.relatedTarget === null)
      moves.push({ to: 'the page', regionHeldOutcome: regionHeldOutcome() });
  };
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('focusout', onFocusOut, true);
  onTestFinished(() => {
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('focusout', onFocusOut, true);
  });
  return () => [...moves];
}

function focusedElement(): FocusTarget {
  const element = document.activeElement;
  return {
    testId: element?.getAttribute('data-testid') ?? null,
    version:
      element?.closest('[data-version]')?.getAttribute('data-version') ??
      element?.closest('[data-file-version-preview]')?.getAttribute('data-file-version-preview') ??
      null,
  };
}

function currentVersion(): string | null {
  const badge = screen
    .queryAllByText('Current')
    .find((element) => element.closest('[data-version]') !== null);
  return badge?.closest('[data-version]')?.getAttribute('data-version') ?? null;
}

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
      <BaseToaster />
    </TooltipProvider>
  );
}

function previewRestoreButton(): HTMLElement {
  const restore = screen
    .getByTestId('viewer')
    .querySelector<HTMLElement>(
      `[data-file-version-preview="${RESTORED_FROM}"] [data-testid="file-version-restore"]`,
    );
  if (restore === null) throw new Error(`no Restore button in the preview of ${RESTORED_FROM}`);
  return restore;
}

async function openRestoreDialog(
  scenario: Pick<Scenario, 'answer' | 'panel'>,
): Promise<HTMLElement> {
  listed = [version(versionIdOf('v2'), 60, { current: true }), version(RESTORED_FROM, 3600)];
  restoreAnswer = scenario.answer;
  const view = renderWithI18n(<TimelineBesideViewer panel="on screen" />);
  await clickFileVersionRow(RESTORED_FROM);
  const preview = await waitFor(() => {
    const found = screen
      .getByTestId('viewer')
      .querySelector<HTMLElement>(`[data-file-version-preview="${RESTORED_FROM}"]`);
    if (found === null) throw new Error(`no preview of ${RESTORED_FROM}`);
    return found;
  });
  const restore = await within(preview).findByTestId('file-version-restore');
  if (scenario.panel === 'collapsed') view.rerender(<TimelineBesideViewer panel="collapsed" />);
  await userEvent.click(restore);
  return screen.findByRole('dialog');
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(async () => {
  listed = [];
  restoreAnswer = 'restored';
  heldLists = null;
  lookupsReachable = true;
  fileAtPath = assetIdOf(PATH);
  fileAtPathOnceRestoreSent = undefined;
  restoresSent = 0;
  movedInHead = MOVED_IN_HEAD;
  listsFail = false;
  listAttempts = 0;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  await cdp().send('Accessibility.enable');
});

afterEach(async () => {
  await cdp().send('Accessibility.disable');
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
  toast.clearAll();
});

describe('a restore outcome in the file Timeline reaches assistive technology', () => {
  for (const scenario of SCENARIOS)
    test(`after ${scenario.name}, the ${scenario.region} region is exposed in the accessibility tree whenever it holds the outcome, including while the dialog is still closing`, async () => {
      const dialog = await openRestoreDialog(scenario);
      const exit = holdDialogExit();

      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
      await exit.reached;
      expect(exit.heldAnimations()).toBeGreaterThan(0);
      await waitFor(() => expect(currentVersion()).toBe(scenario.headAfter));
      await afterTimersAlreadyScheduled();
      await afterNextFrame();
      const whileClosing = await regionInAccessibilityTree(scenario.region);
      expect(document.querySelector('[role="dialog"][data-closed]')).not.toBeNull();
      exit.release();
      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await expect.poll(() => regionText(scenario.region), { timeout: 5_000 }).toBe(scenario.copy);
      const afterClose = await regionInAccessibilityTree(scenario.region);

      const samples = [
        { moment: 'while the dialog is closing', ...whileClosing },
        { moment: 'after the dialog has closed', ...afterClose },
      ];
      const holdingOutcome = samples.filter((sample) => sample.domText === scenario.copy);
      expect(holdingOutcome.map(({ moment, exposedText }) => ({ moment, exposedText }))).toEqual(
        holdingOutcome.map(({ moment }) => ({ moment, exposedText: scenario.copy })),
      );
      expect(afterClose.domText).toBe(scenario.copy);
    });

  const MOTIONS: readonly Motion[] = ['default motion', 'reduced motion'];
  for (const scenario of SCENARIOS)
    for (const motion of MOTIONS)
      test(`after ${scenario.name}, at ${motion}, no focus move lands once the ${scenario.region} region holds the outcome, focus ends on ${scenario.focusTargetName}, and the region exposes the outcome`, async () => {
        if (motion === 'reduced motion') await emulateReducedMotion();
        const dialog = await openRestoreDialog(scenario);
        const focusMoves = recordFocusMoves(scenario.region, scenario.copy);

        await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
        await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
        await expect
          .poll(() => regionText(scenario.region), { timeout: 5_000 })
          .toBe(scenario.copy);
        await waitFor(() => expect(currentVersion()).toBe(scenario.headAfter));
        await expect.poll(focusedElement, { timeout: 5_000 }).toEqual(scenario.focusTarget);
        await afterTimersAlreadyScheduled();
        await afterNextFrame();
        const settled = await regionInAccessibilityTree(scenario.region);

        expect(focusMoves().length).toBeGreaterThan(0);
        expect(focusMoves().filter((move) => move.regionHeldOutcome)).toEqual([]);
        expect(focusedElement()).toEqual(scenario.focusTarget);
        expect(settled.exposedText).toBe(scenario.copy);
      });

  for (const scenario of LOST_ANSWER_SCENARIOS)
    test(`after ${scenario.name}, the ${scenario.region} region is exposed in the accessibility tree when the list refresh changes its copy while a second restore dialog is open`, async () => {
      const firstDialog = await openRestoreDialog({ answer: 'unconfirmed', panel: scenario.panel });
      const lists = holdLists();

      await userEvent.click(within(firstDialog).getByTestId('file-version-restore-confirm'));
      await lists.reached;
      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await expect.poll(() => regionText(scenario.region), { timeout: 5_000 }).toBe(CHECKING_COPY);
      await userEvent.click(await waitFor(previewRestoreButton));
      const secondDialog = await screen.findByRole('dialog');
      await waitFor(() => expect(secondDialog.contains(document.activeElement)).toBe(true));
      const beforeRelist = regionText(scenario.region);
      lists.release();
      await expect
        .poll(() => regionText(scenario.region), { timeout: 5_000 })
        .toBe(scenario.copyAfterRelist);
      await afterTimersAlreadyScheduled();
      await afterNextFrame();
      const sample = await regionInAccessibilityTree(scenario.region);
      const atSample = {
        beforeRelist,
        dialogs: [...document.querySelectorAll('[role="dialog"]')].map((element) => ({
          second: element === secondDialog,
          open: element.hasAttribute('data-open'),
        })),
        focusInSecondDialog: secondDialog.contains(document.activeElement),
        domText: sample.domText,
      };

      expect(atSample).toEqual({
        beforeRelist: CHECKING_COPY,
        dialogs: [{ second: true, open: true }],
        focusInSecondDialog: true,
        domText: scenario.copyAfterRelist,
      });
      expect(sample.exposedText).toBe(scenario.copyAfterRelist);
    });
});

test('a restore that committed before its answer failed says it could not confirm and lists the restored version, instead of asking to try again', async () => {
  const dialog = await openRestoreDialog({ answer: 'committed', panel: 'on screen' });

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe('Couldn’t confirm the restore. The list shows the file’s current version.');
  await waitFor(() => expect(currentVersion()).toBe(versionIdOf('restore')));
});

test('a restore refused because the brain failed to finish opening says so instead of asking to try again', async () => {
  const dialog = await openRestoreDialog({ answer: 'project-open-failed', panel: 'on screen' });

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe("This brain couldn't finish opening, so editing is off.");
  expect(currentVersion()).toBe(versionIdOf('v2'));
});

test('a restore whose check of the file at its path cannot reach the cloud says the restore failed, sends no restore and leaves the file unchanged', async () => {
  const dialog = await openRestoreDialog({ answer: 'restored', panel: 'on screen' });
  lookupsReachable = false;

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe('Restore failed. The file is unchanged.');
  expect(restoresSent).toBe(0);
  expect(currentVersion()).toBe(versionIdOf('v2'));
});

describe('a restore confirmed after the path stopped naming the previewed file', () => {
  for (const scenario of PATH_CHANGED_SCENARIOS)
    test(`when the path names ${scenario.atPath} with the panel ${scenario.panel}, no restore is sent, the refusal stays in the ${scenario.region} region once the Timeline has listed the path again, and the preview ${scenario.previewKept ? 'stays open without offering Restore' : 'closes'}`, async () => {
      const dialog = await openRestoreDialog({ answer: 'restored', panel: scenario.panel });
      fileAtPath = scenario.atPath === 'no file' ? null : MOVED_IN_FILE;

      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await expect.poll(currentVersion, { timeout: 5_000 }).toBe(scenario.headAfter);
      await expect.poll(() => regionText(scenario.region), { timeout: 5_000 }).toBe(scenario.copy);
      await afterTimersAlreadyScheduled();
      await afterNextFrame();

      const preview = screen
        .getByTestId('viewer')
        .querySelector(`[data-file-version-preview="${RESTORED_FROM}"]`);
      expect({
        outcome: regionText(scenario.region),
        timelineFailure: screen.getByTestId('file-history-failure').textContent,
        restoresSent,
        previewOpen: preview !== null,
        restoreOffered:
          preview !== null &&
          preview.querySelector('[data-testid="file-version-restore"]') !== null,
      }).toEqual({
        outcome: scenario.copy,
        timelineFailure: scenario.timelineFailure,
        restoresSent: 0,
        previewOpen: scenario.previewKept,
        restoreOffered: false,
      });
    });
});

const OUTCOME_UNKNOWN_COPY =
  'Couldn’t confirm whether the restore finished. That file is no longer at this path.';

describe('a restore whose answer was lost while the path stopped naming the restored file', () => {
  for (const atPath of ['no file', 'another file'] as const)
    test(`when the path then names ${atPath}, the status keeps the outcome unknown instead of pointing at the list, and no second restore is sent`, async () => {
      const dialog = await openRestoreDialog({ answer: 'unconfirmed', panel: 'on screen' });
      fileAtPathOnceRestoreSent = atPath === 'no file' ? null : MOVED_IN_FILE;

      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
      await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
      await expect
        .poll(currentVersion, { timeout: 5_000 })
        .toBe(atPath === 'no file' ? null : MOVED_IN_HEAD.version);
      await expect
        .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
        .not.toBe(CHECKING_COPY);
      await afterTimersAlreadyScheduled();
      await afterNextFrame();

      expect({ outcome: regionText('file-restore-status'), restoresSent }).toEqual({
        outcome: OUTCOME_UNKNOWN_COPY,
        restoresSent: 1,
      });
    });
});

test('a restore whose answer was lost, after the path held no file and then held the restored file again but its versions failed to list, keeps the outcome unconfirmed instead of saying the file left the path', async () => {
  const dialog = await openRestoreDialog({ answer: 'unconfirmed', panel: 'on screen' });
  fileAtPathOnceRestoreSent = null;
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout'],
    shouldAdvanceTime: true,
    shouldClearNativeTimers: true,
  });
  onTestFinished(() => vi.useRealTimers());

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe(OUTCOME_UNKNOWN_COPY);
  fileAtPath = assetIdOf(PATH);
  listsFail = true;
  const attemptsBefore = listAttempts;

  await vi.advanceTimersByTimeAsync(FILE_HISTORY_POLL_BASE_MS * 2);
  await expect.poll(() => listAttempts, { timeout: 5_000 }).toBeGreaterThan(attemptsBefore);
  vi.useRealTimers();
  await afterTimersAlreadyScheduled();
  await afterNextFrame();

  expect({
    outcome: regionText('file-restore-status'),
    timelineFailure: screen.getByTestId('file-history-failure').textContent,
    restoresSent,
  }).toEqual({
    outcome: CHECKING_COPY,
    timelineFailure: 'History unavailable',
    restoresSent: 1,
  });
});

test('a restore whose answer was lost while the path came to name another file with the same bytes, with the panel collapsed, keeps the outcome unknown in the preview and offers no Restore', async () => {
  movedInHead = { ...MOVED_IN_HEAD, etag: version(RESTORED_FROM, 0).etag };
  const dialog = await openRestoreDialog({ answer: 'unconfirmed', panel: 'collapsed' });
  fileAtPathOnceRestoreSent = MOVED_IN_FILE;

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));
  await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
  await expect.poll(currentVersion, { timeout: 5_000 }).toBe(MOVED_IN_HEAD.version);
  await expect
    .poll(() => regionText('file-version-preview-status'), { timeout: 5_000 })
    .not.toBe(CHECKING_COPY);
  await afterTimersAlreadyScheduled();
  await afterNextFrame();

  const preview = screen
    .getByTestId('viewer')
    .querySelector(`[data-file-version-preview="${RESTORED_FROM}"]`);
  expect({
    outcome: regionText('file-version-preview-status'),
    previewOpen: preview !== null,
    restoreOffered:
      preview !== null && preview.querySelector('[data-testid="file-version-restore"]') !== null,
    restoresSent,
  }).toEqual({
    outcome: OUTCOME_UNKNOWN_COPY,
    previewOpen: true,
    restoreOffered: false,
    restoresSent: 1,
  });
});

test('a restore refused because the version can no longer be read says so and marks that version no longer readable', async () => {
  const dialog = await openRestoreDialog({ answer: 'unreadable', panel: 'on screen' });

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe('This version can no longer be read.');
  expect(
    document.querySelector(
      `[data-version="${RESTORED_FROM}"] [data-testid="file-version-row-unreadable"]`,
    )?.textContent,
  ).toBe('No longer readable');
  expect(currentVersion()).toBe(versionIdOf('v2'));
});

test('a restore answered with no new version says nothing changed, relists the file and keeps the current version', async () => {
  const dialog = await openRestoreDialog({ answer: 'unchanged', panel: 'on screen' });
  const attemptsBefore = listAttempts;

  await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

  await expect
    .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
    .toBe('This version already matches the current file, so nothing changed.');
  await expect.poll(() => listAttempts, { timeout: 5_000 }).toBeGreaterThan(attemptsBefore);
  expect(restoresSent).toBe(1);
  expect(currentVersion()).toBe(versionIdOf('v2'));
});

describe('a restore answer this build cannot read', () => {
  const UNREADABLE_ANSWERS: readonly Answer[] = ['without version', 'without etag'];
  for (const unreadable of UNREADABLE_ANSWERS)
    test(`an answer ${unreadable} is not taken as restored, and the outcome stays unconfirmed once the list shows the file’s current version`, async () => {
      const dialog = await openRestoreDialog({ answer: unreadable, panel: 'on screen' });

      await userEvent.click(within(dialog).getByTestId('file-version-restore-confirm'));

      await expect
        .poll(() => regionText('file-restore-status'), { timeout: 5_000 })
        .toBe('Couldn’t confirm the restore. The list shows the file’s current version.');
      expect(currentVersion()).toBe(versionIdOf('restore'));
    });
});
