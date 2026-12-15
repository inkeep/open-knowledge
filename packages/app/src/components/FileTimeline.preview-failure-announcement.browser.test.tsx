import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp, userEvent } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { clickFileVersionRow } from '@/components/file-version-row-click.test-helper';
import { FileViewerRegion } from '@/components/file-viewer-region';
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
const PATH = 'files/archive.zip';
const FILE_NAME = 'archive.zip';
const OPENED_AT = Date.now();
const PREVIEWED = versionIdOf('v1');
const VERSION_DOWNLOAD = new RegExp(
  `^/v1/brains/${BRAIN}/assets/${assetIdOf(PATH)}/versions/([^/]+)/download$`,
);

const UNAVAILABLE_COPY = 'Temporarily unavailable, try again.';
const OFFLINE_COPY = 'Not available offline. This will load when you reconnect.';
const UNREADABLE_COPY = 'No longer readable';

type Activation = 'pointer' | 'keyboard';
type Timing = 'at once' | 'after the row has focus';

interface Scenario {
  readonly cause: string;
  readonly answer: () => Response | Promise<Response>;
  readonly copy: string;
  readonly activation: Activation;
  readonly timing: Timing;
}

const BYTES_UNAVAILABLE = {
  cause: 'the version’s bytes answer 503',
  answer: () => new Response(null, { status: 503 }),
  copy: UNAVAILABLE_COPY,
} as const;

const BYTES_GONE = {
  cause: 'the version’s bytes answer 404',
  answer: () => new Response(null, { status: 404 }),
  copy: UNREADABLE_COPY,
} as const;

const SCENARIOS: readonly Scenario[] = [
  { ...BYTES_UNAVAILABLE, activation: 'pointer', timing: 'at once' },
  { ...BYTES_UNAVAILABLE, activation: 'pointer', timing: 'after the row has focus' },
  { ...BYTES_UNAVAILABLE, activation: 'keyboard', timing: 'at once' },
  { ...BYTES_GONE, activation: 'pointer', timing: 'at once' },
  { ...BYTES_GONE, activation: 'pointer', timing: 'after the row has focus' },
  {
    cause: 'the version’s bytes cannot be reached',
    answer: () => Promise.reject(new TypeError('Failed to fetch')),
    copy: OFFLINE_COPY,
    activation: 'pointer',
    timing: 'at once',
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
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(OPENED_AT - secondsAgo * 1000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

const LISTED: readonly AssetVersion[] = [
  version(versionIdOf('v2'), 60, { current: true }),
  version(PREVIEWED, 3600),
];

interface Hold {
  readonly reach: () => void;
  readonly opened: Promise<void>;
}

let failing: Scenario['answer'] | null = null;
let held: Hold | null = null;

async function failingAnswer(): Promise<Response | null> {
  const answer = failing;
  if (answer === null) return null;
  const hold = held;
  if (hold !== null) {
    hold.reach();
    await hold.opened;
  }
  return answer();
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  if (versions?.kind === 'list' && versions.assetId === assetIdOf(PATH))
    return Response.json({ items: LISTED, nextCursor: null });
  const url = new URL(request.url);
  const version = VERSION_DOWNLOAD.exec(url.pathname)?.[1];
  if (version !== undefined)
    return (
      (decodeURIComponent(version) === PREVIEWED ? await failingAnswer() : null) ??
      new Response(null, { status: 200 })
    );
  if (url.pathname === `/v1/brains/${BRAIN}/assets/download`)
    return new Response(null, { status: 200 });
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

interface Gate {
  readonly reached: Promise<void>;
  readonly release: () => void;
}

function holdFailingAnswer(): Gate {
  const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  held = { reach, opened };
  const release = () => {
    held = null;
    open();
  };
  onTestFinished(release);
  return { reached, release };
}

interface DomNode {
  readonly backendNodeId: number;
  readonly attributes?: readonly string[];
  readonly children?: readonly DomNode[];
  readonly contentDocument?: DomNode;
  readonly shadowRoots?: readonly DomNode[];
}

interface AxValue {
  readonly value?: unknown;
}

interface AxNode {
  readonly nodeId: string;
  readonly frameId?: string;
  readonly childIds?: readonly string[];
  readonly ignored: boolean;
  readonly backendDOMNodeId?: number;
  readonly role?: AxValue;
  readonly name?: AxValue;
  readonly description?: AxValue;
  readonly properties?: readonly { readonly name: string; readonly value: AxValue }[];
}

function attributeOf(node: DomNode, name: string): string | null {
  const attributes = node.attributes ?? [];
  for (let index = 0; index < attributes.length; index += 2)
    if (attributes[index] === name) return attributes[index + 1] ?? null;
  return null;
}

function firstNode(node: DomNode, matches: (candidate: DomNode) => boolean): DomNode | null {
  if (matches(node)) return node;
  const nested = [
    ...(node.children ?? []),
    ...(node.contentDocument === undefined ? [] : [node.contentDocument]),
    ...(node.shadowRoots ?? []),
  ];
  for (const child of nested) {
    const found = firstNode(child, matches);
    if (found !== null) return found;
  }
  return null;
}

async function backendNodeWithin(
  scope: readonly [string, string],
  matches: (candidate: DomNode) => boolean,
): Promise<number> {
  const { root } = (await cdp().send('DOM.getDocument', { depth: -1, pierce: true })) as {
    readonly root: DomNode;
  };
  return backendNodeIn(root, scope, matches);
}

function backendNodeIn(
  root: DomNode,
  scope: readonly [string, string],
  matches: (candidate: DomNode) => boolean,
): number {
  const container = firstNode(root, (node) => attributeOf(node, scope[0]) === scope[1]);
  if (container === null) throw new Error(`the browser reports no [${scope[0]}="${scope[1]}"]`);
  const found = firstNode(container, matches);
  if (found === null) throw new Error(`nothing in [${scope[0]}="${scope[1]}"] matches`);
  return found.backendNodeId;
}

async function axNodeOf(backendNodeId: number): Promise<AxNode> {
  const { nodes } = (await cdp().send('Accessibility.getPartialAXTree', {
    backendNodeId,
    fetchRelatives: false,
  })) as { readonly nodes: readonly AxNode[] };
  const node = nodes.find((candidate) => candidate.backendDOMNodeId === backendNodeId);
  if (node === undefined) throw new Error('the accessibility tree has no node for that element');
  return node;
}

function stringOf(value: AxValue | undefined): string {
  return typeof value?.value === 'string' ? value.value : '';
}

function propertyOf(node: AxNode, name: string): unknown {
  return node.properties?.find((property) => property.name === name)?.value.value;
}

function occurrences(text: string, copy: string): number {
  return text.split(copy).length - 1;
}

interface RowAnnouncement {
  readonly focused: boolean;
  readonly pressed: boolean;
  readonly name: string;
  readonly description: string;
}

async function rowAnnouncement(versionId: string): Promise<RowAnnouncement> {
  const row = await axNodeOf(
    await backendNodeWithin(
      ['data-version', versionId],
      (node) => attributeOf(node, 'data-testid') === 'file-version-row',
    ),
  );
  return {
    focused: propertyOf(row, 'focused') === true,
    pressed: propertyOf(row, 'pressed') === 'true',
    name: stringOf(row.name),
    description: stringOf(row.description),
  };
}

interface Observed {
  readonly focused: boolean;
  readonly pressed: boolean;
  readonly copyInName: number;
  readonly copyInDescription: number;
  readonly liveStatusRegionsHoldingCopy: readonly unknown[];
  readonly name?: string;
}

async function observe(copy: string, keepName: boolean): Promise<Observed> {
  const { root } = (await cdp().send('DOM.getDocument', { depth: -1, pierce: true })) as {
    readonly root: DomNode;
  };
  const rowId = backendNodeIn(
    root,
    ['data-version', PREVIEWED],
    (node) => attributeOf(node, 'data-testid') === 'file-version-row',
  );
  const previewId = backendNodeIn(root, ['data-file-version-preview', PREVIEWED], () => true);
  const { nodes: ancestors } = (await cdp().send('Accessibility.getAXNodeAndAncestors', {
    backendNodeId: rowId,
  })) as { readonly nodes: readonly AxNode[] };
  const frameId = ancestors.find((node) => stringOf(node.role) === 'RootWebArea')?.frameId;
  if (frameId === undefined) throw new Error('the version row has no accessibility frame');
  const { nodes } = (await cdp().send('Accessibility.getFullAXTree', { frameId })) as {
    readonly nodes: readonly AxNode[];
  };
  const row = nodes.find((node) => node.backendDOMNodeId === rowId);
  const preview = nodes.find((node) => node.backendDOMNodeId === previewId);
  if (row === undefined || preview === undefined)
    throw new Error('the accessibility snapshot has no version row or preview');
  const byId = new Map(nodes.map((node) => [node.nodeId, node]));
  const subtree = (rootNode: AxNode): readonly AxNode[] => {
    const found: AxNode[] = [rootNode];
    for (const id of rootNode.childIds ?? []) {
      const child = byId.get(id);
      if (child === undefined) throw new Error(`the accessibility snapshot is missing child ${id}`);
      found.push(...subtree(child));
    }
    return found;
  };
  const holding = subtree(preview)
    .filter((node) => !node.ignored && stringOf(node.role) === 'status')
    .filter(
      (region) =>
        occurrences(
          subtree(region)
            .filter((node) => !node.ignored && stringOf(node.role) === 'StaticText')
            .map((node) => stringOf(node.name))
            .join(''),
          copy,
        ) > 0,
    )
    .map((region) => propertyOf(region, 'live'));
  return {
    focused: propertyOf(row, 'focused') === true,
    pressed: propertyOf(row, 'pressed') === 'true',
    copyInName: occurrences(stringOf(row.name), copy),
    copyInDescription: occurrences(stringOf(row.description), copy),
    liveStatusRegionsHoldingCopy: holding,
    ...(keepName ? { name: stringOf(row.name) } : {}),
  };
}

function afterNextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

function TimelineBesideViewer() {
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

async function rowButton(versionId: string): Promise<HTMLElement> {
  return waitFor(() => {
    const found = document.querySelector<HTMLElement>(
      `[data-version="${versionId}"] [data-testid="file-version-row"]`,
    );
    if (found === null) throw new Error(`no row for ${versionId}`);
    return found;
  });
}

function previewElement(versionId: string): HTMLElement | null {
  return screen
    .getByTestId('viewer')
    .querySelector<HTMLElement>(`[data-file-version-preview="${versionId}"]`);
}

async function activate(row: HTMLElement, activation: Activation): Promise<void> {
  if (activation === 'pointer') {
    await clickFileVersionRow(PREVIEWED);
    return;
  }
  row.focus();
  expect({ focused: document.activeElement === row, preview: previewElement(PREVIEWED) }).toEqual({
    focused: true,
    preview: null,
  });
  await userEvent.keyboard(' ');
}

function previewShows(versionId: string, copy: string): boolean {
  return previewElement(versionId)?.textContent?.includes(copy) === true;
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(async () => {
  failing = null;
  held = null;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  await cdp().send('Accessibility.enable');
});

afterEach(async () => {
  await cdp().send('Accessibility.disable');
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('a version preview that fails is announced once by the row that opened it', () => {
  for (const scenario of SCENARIOS) {
    const late = scenario.timing === 'after the row has focus';
    const title = late
      ? `when ${scenario.cause} only after the row activated by ${scenario.activation} has focus, the row is described by “${scenario.copy}” and keeps its name, and the preview’s polite status region holds it`
      : `when ${scenario.cause} as the row is activated by ${scenario.activation}, the row is described by “${scenario.copy}”, its name leaves it out, and the preview’s polite status region holds it`;
    test(title, async () => {
      failing = scenario.answer;
      const gate = late ? holdFailingAnswer() : null;
      renderWithI18n(<TimelineBesideViewer />);
      const row = await rowButton(PREVIEWED);

      await activate(row, scenario.activation);

      let nameBeforeTheFailure: string | undefined;
      if (gate !== null) {
        await gate.reached;
        await waitFor(() => expect(previewElement(PREVIEWED)).not.toBeNull());
        await afterNextFrame();
        const beforeTheFailure = await rowAnnouncement(PREVIEWED);
        expect({
          focused: beforeTheFailure.focused,
          pressed: beforeTheFailure.pressed,
          copyAnnounced: occurrences(
            `${beforeTheFailure.name} ${beforeTheFailure.description}`,
            scenario.copy,
          ),
        }).toEqual({ focused: true, pressed: true, copyAnnounced: 0 });
        nameBeforeTheFailure = beforeTheFailure.name;
        gate.release();
      }
      await expect
        .poll(() => previewShows(PREVIEWED, scenario.copy), { timeout: 5_000 })
        .toBe(true);
      await afterNextFrame();

      await expect
        .poll(() => observe(scenario.copy, late), { timeout: 5_000 })
        .toEqual({
          focused: true,
          pressed: true,
          copyInName: 0,
          copyInDescription: 1,
          liveStatusRegionsHoldingCopy: ['polite'],
          ...(nameBeforeTheFailure === undefined ? {} : { name: nameBeforeTheFailure }),
        });
    });
  }

  test('once the preview of a version whose bytes are gone is closed, that row still announces “No longer readable” once', async () => {
    failing = BYTES_GONE.answer;
    renderWithI18n(<TimelineBesideViewer />);
    const row = await rowButton(PREVIEWED);
    await activate(row, 'pointer');
    await expect
      .poll(() => previewShows(PREVIEWED, UNREADABLE_COPY), { timeout: 5_000 })
      .toBe(true);
    const preview = previewElement(PREVIEWED);
    if (preview === null) throw new Error(`no preview of ${PREVIEWED}`);

    await userEvent.click(within(preview).getByTestId('file-version-preview-close'));
    await waitFor(() => expect(previewElement(PREVIEWED)).toBeNull());
    await afterNextFrame();

    await expect
      .poll(
        async () => {
          const closed = await rowAnnouncement(PREVIEWED);
          return {
            pressed: closed.pressed,
            copyAnnounced: occurrences(`${closed.name} ${closed.description}`, UNREADABLE_COPY),
          };
        },
        { timeout: 5_000 },
      )
      .toEqual({ pressed: false, copyAnnounced: 1 });
  });
});
