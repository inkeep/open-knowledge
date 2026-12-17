import { screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { cdp } from 'vitest/browser';
import { FileTimeline } from '@/components/FileTimeline';
import { TimelineContent } from '@/components/TimelinePanel';
import { editEntry } from '@/components/timeline-fixtures.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetLookupAnswer,
  assetVersionsRequest,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { localApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentMetadataAnswer,
  documentVersionsRequest,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import {
  AFTER_EMPTY_FRAME,
  type Arrival,
  arrivalOf,
  emptyFramesOf,
  LIVE_REGION,
  type LiveRegionEvent,
  recordLiveRegions,
  textOf,
} from '@/test-utils/live-region-frames.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { importFreshFilePanel } from './FilePanel.lazy.test-helper';

const BRAIN = 'p1';
const FILE_PATH = 'files/archive.zip';
const DOCUMENT = 'notes.md';
const EARLIER_DOCUMENT = 'plans.md';
const LOADING_COPY = 'Loading timeline history';
const OFFLINE_COPY = 'Not available offline. This will load when you reconnect.';
const READER_CONTROL_COPY = 'Reader control';
const COPY_DEADLINE_MS = 5_000;
const EARLIER_DOCUMENT_VERSION = editEntry('a'.repeat(40), 'Ada');

interface HistoryHold {
  readonly requests: () => number;
}

let heldKey: string | null = null;
let heldRequests = 0;

function holdHistoryOf(key: string): HistoryHold {
  heldKey = key;
  heldRequests = 0;
  return { requests: () => heldRequests };
}

function untilAborted(signal: AbortSignal): Promise<Response> {
  return new Promise((_resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  });
}

function history(
  key: string | null,
  signal: AbortSignal,
  items: readonly unknown[],
): Response | Promise<Response> {
  if (key !== null && key === heldKey) {
    heldRequests += 1;
    return untilAborted(signal);
  }
  return Response.json({ items, nextCursor: null });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const metadata = documentMetadataAnswer(request);
  if (metadata !== null) return metadata;
  const pageVersions = documentVersionsRequest(request);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup')
    return versions.path === heldKey
      ? history(versions.path, request.signal, [])
      : assetLookupAnswer(versions.path);
  if (versions?.kind === 'list') return history(null, request.signal, []);
  if (pageVersions?.kind === 'list')
    return history(
      pageVersions.documentPath,
      request.signal,
      pageVersions.documentPath === EARLIER_DOCUMENT ? [EARLIER_DOCUMENT_VERSION] : [],
    );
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
  readonly ignored: boolean;
  readonly backendDOMNodeId?: number;
  readonly name?: { readonly value?: unknown };
  readonly properties?: readonly {
    readonly name: string;
    readonly value?: { readonly value?: unknown };
  }[];
}

interface ExposedRegion {
  readonly region: string;
  readonly ignored: boolean;
  readonly name: unknown;
  readonly text: string;
  readonly live: unknown;
  readonly busy: boolean;
  readonly arrival: Arrival;
}

function attributeOf(node: DomNode, name: string): string | null {
  const attributes = node.attributes ?? [];
  for (let index = 0; index < attributes.length; index += 2)
    if (attributes[index] === name) return attributes[index + 1] ?? null;
  return null;
}

function nodeWithTestId(node: DomNode, testId: string): DomNode | null {
  if (attributeOf(node, 'data-testid') === testId) return node;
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

function isLiveRegionNode(node: DomNode): boolean {
  const role = attributeOf(node, 'role');
  const live = attributeOf(node, 'aria-live');
  return (
    role === 'status' || role === 'alert' || role === 'log' || (live !== null && live !== 'off')
  );
}

function liveRegionNodesUnder(node: DomNode): DomNode[] {
  return (node.children ?? []).flatMap((child) => [
    ...(isLiveRegionNode(child) ? [child] : []),
    ...liveRegionNodesUnder(child),
  ]);
}

function describeRegion(element: Element): string {
  return (
    element.getAttribute('data-testid') ??
    [element.getAttribute('role'), element.getAttribute('aria-label')].filter(Boolean).join(' ')
  );
}

async function accessibilityOf(
  backendNodeId: number,
): Promise<Omit<ExposedRegion, 'region' | 'arrival'>> {
  const session = cdp();
  const { nodes } = (await session.send('Accessibility.getPartialAXTree', {
    backendNodeId,
    fetchRelatives: false,
  })) as { readonly nodes: readonly AxNode[] };
  const node = nodes.find((candidate) => candidate.backendDOMNodeId === backendNodeId);
  if (node === undefined)
    throw new Error(`the accessibility tree has no node for ${backendNodeId}`);
  const { nodes: texts } = (await session.send('Accessibility.queryAXTree', {
    backendNodeId,
    role: 'StaticText',
  })) as { readonly nodes: readonly AxNode[] };
  const property = (name: string) =>
    node.properties?.find((candidate) => candidate.name === name)?.value?.value;
  return {
    ignored: node.ignored,
    name: node.name?.value,
    text: texts
      .filter((text) => !text.ignored)
      .map((text) => (typeof text.name?.value === 'string' ? text.name.value : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
    live: property('live') ?? null,
    busy: Boolean(property('busy')),
  };
}

async function exposedInAccessibilityTree(
  events: readonly LiveRegionEvent[],
  control: Element,
  copy: string = LOADING_COPY,
): Promise<{ readonly control: ExposedRegion; readonly timeline: readonly ExposedRegion[] }> {
  const { root } = (await cdp().send('DOM.getDocument', { depth: -1, pierce: true })) as {
    readonly root: DomNode;
  };
  const controlNode = nodeWithTestId(root, 'reader-control');
  const hostNode = nodeWithTestId(root, 'timeline-host');
  if (controlNode === null || hostNode === null)
    throw new Error('the browser reports no reader control or no Timeline host');
  const elements = [...screen.getByTestId('timeline-host').querySelectorAll(LIVE_REGION)];
  const nodes = liveRegionNodesUnder(hostNode);
  const paired = elements.map((element, index) => {
    const node = nodes[index];
    if (
      nodes.length !== elements.length ||
      node === undefined ||
      attributeOf(node, 'role') !== element.getAttribute('role') ||
      attributeOf(node, 'data-testid') !== element.getAttribute('data-testid')
    )
      throw new Error('the browser and the page list different live regions in the Timeline');
    return { element, node };
  });
  const timeline: ExposedRegion[] = [];
  for (const { element, node } of paired)
    timeline.push({
      region: describeRegion(element),
      ...(await accessibilityOf(node.backendNodeId)),
      arrival: arrivalOf(events, element, copy),
    });
  return {
    control: {
      region: describeRegion(control),
      ...(await accessibilityOf(controlNode.backendNodeId)),
      arrival: arrivalOf(events, control, READER_CONTROL_COPY),
    },
    timeline,
  };
}

function afterNextFrame(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => resolve()));
}

async function writtenReaderControl(events: () => readonly LiveRegionEvent[]): Promise<Element> {
  const control = document.createElement('div');
  control.setAttribute('role', 'status');
  control.setAttribute('data-testid', 'reader-control');
  document.body.append(control);
  onTestFinished(() => control.remove());
  await expect
    .poll(() => emptyFramesOf(events(), control), { timeout: COPY_DEADLINE_MS })
    .toBeGreaterThanOrEqual(2);
  control.textContent = READER_CONTROL_COPY;
  return control;
}

async function untilCopyOrDeadline(copy: string = LOADING_COPY): Promise<void> {
  const host = screen.getByTestId('timeline-host');
  const deadline = performance.now() + COPY_DEADLINE_MS;
  while (
    performance.now() < deadline &&
    ![...host.querySelectorAll(LIVE_REGION)].some((region) => textOf(region) === copy)
  )
    await afterNextFrame();
  await afterNextFrame();
  await afterNextFrame();
}

function FileTimelineHost({ onScreen }: { readonly onScreen: boolean }) {
  return (
    <TooltipProvider>
      <div data-testid="timeline-host" className="h-[32rem]" inert={!onScreen}>
        <FileTimeline path={FILE_PATH} onScreen={onScreen} />
      </div>
    </TooltipProvider>
  );
}

function PageTimelineHost({
  documentPath,
  onScreen = true,
}: {
  readonly documentPath: string;
  readonly onScreen?: boolean;
}) {
  return (
    <TooltipProvider>
      <div data-testid="timeline-host" className="h-[32rem]" inert={!onScreen}>
        <TimelineContent documentPath={documentPath} onScreen={onScreen} />
      </div>
    </TooltipProvider>
  );
}

interface LoadingStart {
  readonly timeline: 'file Timeline' | 'page Timeline';
  readonly when: string;
  readonly prepare: () => Promise<() => HistoryHold>;
}

const LOADING_STARTS: readonly LoadingStart[] = [
  {
    timeline: 'page Timeline',
    when: 'the page panel is expanded while its history is still loading',
    prepare: async () => {
      const hold = holdHistoryOf(DOCUMENT);
      const view = renderWithI18n(<PageTimelineHost documentPath={DOCUMENT} onScreen={false} />);
      await expect.poll(hold.requests).toBeGreaterThan(0);
      await untilCopyOrDeadline();
      return () => {
        view.rerender(<PageTimelineHost documentPath={DOCUMENT} onScreen />);
        return hold;
      };
    },
  },
  {
    timeline: 'file Timeline',
    when: 'a file opens with the panel on screen',
    prepare: async () => () => {
      const hold = holdHistoryOf(FILE_PATH);
      renderWithI18n(<FileTimelineHost onScreen />);
      return hold;
    },
  },
  {
    timeline: 'file Timeline',
    when: 'the collapsed panel of a file whose history has not loaded is expanded',
    prepare: async () => {
      const hold = holdHistoryOf(FILE_PATH);
      const view = renderWithI18n(<FileTimelineHost onScreen={false} />);
      await expect
        .poll(() => screen.getByTestId('timeline-host').querySelectorAll(LIVE_REGION).length)
        .toBeGreaterThan(0);
      await untilCopyOrDeadline();
      expect(hold.requests()).toBe(0);
      return () => {
        view.rerender(<FileTimelineHost onScreen />);
        return hold;
      };
    },
  },
  {
    timeline: 'page Timeline',
    when: 'the Timeline opens for a document',
    prepare: async () => () => {
      const hold = holdHistoryOf(DOCUMENT);
      renderWithI18n(<PageTimelineHost documentPath={DOCUMENT} />);
      return hold;
    },
  },
  {
    timeline: 'page Timeline',
    when: 'another document opens with the Timeline already open',
    prepare: async () => {
      const view = renderWithI18n(<PageTimelineHost documentPath={EARLIER_DOCUMENT} />);
      await screen.findByTestId('timeline-entry-open');
      await afterNextFrame();
      return () => {
        const hold = holdHistoryOf(DOCUMENT);
        view.rerender(<PageTimelineHost documentPath={DOCUMENT} />);
        return hold;
      };
    },
  },
];

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(async () => {
  heldKey = null;
  heldRequests = 0;
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
  publishListedDocuments([DOCUMENT, EARLIER_DOCUMENT]);
  await cdp().send('Accessibility.enable');
});

afterEach(async () => {
  await cdp().send('Accessibility.disable');
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('a Timeline whose history starts loading tells assistive technology', () => {
  for (const start of LOADING_STARTS)
    test(`when ${start.when}, the ${start.timeline} exposes "${LOADING_COPY}" as the text of a polite live region that is not busy and held it only after staying exposed and empty for a whole frame`, async () => {
      const trigger = await start.prepare();
      const events = recordLiveRegions();
      const control = await writtenReaderControl(events);

      const hold = trigger();
      await expect.poll(hold.requests, { timeout: COPY_DEADLINE_MS }).toBeGreaterThan(0);
      await untilCopyOrDeadline();
      const exposed = await exposedInAccessibilityTree(events(), control);

      expect(exposed.control).toEqual({
        region: 'reader-control',
        ignored: false,
        name: '',
        text: READER_CONTROL_COPY,
        live: 'polite',
        busy: false,
        arrival: AFTER_EMPTY_FRAME,
      });
      expect(hold.requests()).toBeGreaterThan(0);
      expect(
        exposed.timeline.filter((region) => region.text === LOADING_COPY),
        `live regions in the ${start.timeline} while its history loads: ${JSON.stringify(exposed.timeline)}`,
      ).toEqual([
        expect.objectContaining({
          ignored: false,
          text: LOADING_COPY,
          live: 'polite',
          busy: false,
          arrival: AFTER_EMPTY_FRAME,
        }),
      ]);
    });
});

function timelineHostHolds(copy: string): boolean {
  return [...screen.getByTestId('timeline-host').querySelectorAll(LIVE_REGION)].some(
    (region) => textOf(region) === copy,
  );
}

function FilePanelHost({
  Panel,
}: {
  readonly Panel: Awaited<ReturnType<typeof importFreshFilePanel>>;
}) {
  return (
    <TooltipProvider>
      <div data-testid="timeline-host" className="h-[32rem]">
        <Panel path={FILE_PATH} isCollapsed={false} />
      </div>
    </TooltipProvider>
  );
}

describe('a file Timeline that cannot load offline tells assistive technology', () => {
  test(`the panel of a file opened offline exposes "${OFFLINE_COPY}" as the text of a polite live region that is not busy and held it only after staying exposed and empty for a whole frame`, async () => {
    const onLine = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => onLine.mockRestore());
    const events = recordLiveRegions();
    const control = await writtenReaderControl(events);
    const hold = holdHistoryOf(FILE_PATH);

    const Panel = await importFreshFilePanel();
    const view = renderWithI18n(<FilePanelHost Panel={Panel} />);
    await untilCopyOrDeadline(OFFLINE_COPY);
    const exposed = await exposedInAccessibilityTree(events(), control, OFFLINE_COPY);

    expect(exposed.control).toEqual({
      region: 'reader-control',
      ignored: false,
      name: '',
      text: READER_CONTROL_COPY,
      live: 'polite',
      busy: false,
      arrival: AFTER_EMPTY_FRAME,
    });
    expect(
      exposed.timeline.filter((region) => region.text === OFFLINE_COPY),
      `live regions in the file Timeline panel while offline: ${JSON.stringify(exposed.timeline)}`,
    ).toEqual([
      expect.objectContaining({
        ignored: false,
        text: OFFLINE_COPY,
        live: 'polite',
        busy: false,
        arrival: AFTER_EMPTY_FRAME,
      }),
    ]);

    await vi.dynamicImportSettled();
    view.rerender(<FilePanelHost key="reopened" Panel={Panel} />);
    await expect
      .poll(() => timelineHostHolds(OFFLINE_COPY), { timeout: COPY_DEADLINE_MS })
      .toBe(true);
    expect(hold.requests()).toBe(0);

    onLine.mockReturnValue(true);
    window.dispatchEvent(new Event('online'));
    await expect
      .poll(() => timelineHostHolds(OFFLINE_COPY), { timeout: COPY_DEADLINE_MS })
      .toBe(false);
    await expect.poll(() => hold.requests(), { timeout: COPY_DEADLINE_MS }).toBeGreaterThan(0);
  });
});
