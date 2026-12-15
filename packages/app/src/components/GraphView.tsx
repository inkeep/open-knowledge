import { Trans, useLingui } from '@lingui/react/macro';
import { useTheme } from 'next-themes';
import {
  type FocusEvent,
  type KeyboardEvent,
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
} from 'react';
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from 'react-force-graph-2d';
import { linkedFilePath } from '@/components/linked-document-path';
import { usePageList } from '@/components/PageListContext';
import { isKnownPageOrTextDocName } from '@/components/page-membership';
import { Spinner } from '@/components/ui/spinner';
import type { DocumentIndex } from '@/editor/document-index';
import { prefersReducedMotion, useReducedMotion } from '@/hooks/use-reduced-motion';
import { pushRoute } from '@/lib/app-route';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import { createConnectivityRetry } from '@/lib/connectivity-retry';
import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { asksForNewWindow } from '@/lib/external-link';
import { readLinkGraph } from '@/lib/link-graph-client';
import { linkIndexBuildingWaitMs } from '@/lib/link-index-building';
import { isShownBrainFileAddress } from '@/lib/own-link-hand-off';
import { BRAIN_CHANGES, createFreshness, refreshOnReturn, stampFetch } from '@/lib/return-refresh';
import { cn } from '@/lib/utils';
import { clusterColor } from './graph-colors';
import { graphKeyboardOrder, graphKeyStep, graphNodeAfter } from './graph-keyboard';
import {
  type GraphLabelLayoutLink,
  type GraphLabelLayoutNode,
  type GraphLabelPlacement,
  planGraphLabels,
} from './graph-label-layout';
import { buildGraphLabelDescriptors } from './graph-label-utils';
import { filterGraphSkillNodes, type GraphSkillVisibility } from './graph-skill-filter';
import { type GraphPalette, withAlpha } from './graph-theme';
import {
  buildGraphLinkSignature,
  buildGraphNodeSignature,
  type GraphData,
  type GraphDocClickBehavior,
  type GraphDocDisplayState,
  type GraphLink,
  type GraphNode,
  type GraphNodeSelection,
  type GraphNodeVisualState,
  getGraphLinkEndpointId,
  getGraphNodeCanvasRadius,
  getGraphNodePointerRadius,
  getGraphNodeTooltipLabel,
  getGraphNodeVisualState,
  haveSameGraphObjects,
  reconcileGraphData,
  resolveGraphNodeClickAction,
  serverDisplayIntent,
} from './graph-view-utils';
import { openWebNode } from './graph-web-node';
import { resolveTargetNavigationIntent } from './target-navigation-intent';

const FOCUS_ANIMATION_MS = 350;
const FOCUS_RETRY_INTERVAL_MS = 120;
const FOCUS_RETRY_DISTANCE_PX = 18;
const FINAL_SETTLE_DRIFT_PX = 28;
const BACKGROUND_CLICK_TOLERANCE_PX = 5;
const GRAPH_SETTLE_TICKS = 150;

const NODE_BIRTH_MS = 520;
const LINK_BIRTH_MS = 480;
const LABEL_MIN_BIRTH = 0.65;

function easeOut(p: number): number {
  const c = 1 - p;
  return 1 - c * c * c;
}

function birthProgress(bornAt: number | undefined, now: number, durationMs: number): number {
  if (durationMs <= 0 || typeof bornAt !== 'number') return 1;
  const age = now - bornAt;
  if (age >= durationMs) return 1;
  if (age < 0) return 0;
  return easeOut(age / durationMs);
}

interface FocusState {
  key: string;
  lastX: number | null;
  lastY: number | null;
  lastAt: number;
}

interface GraphNodeHitbox {
  x: number;
  y: number;
  radiusPx: number;
  state: GraphNodeVisualState;
}

interface BackgroundPointerState {
  pointerId: number;
  button: number;
  clientX: number;
  clientY: number;
  target: GraphPointerTarget;
}

type GraphPointerTarget =
  | { kind: 'background' }
  | { kind: 'link' }
  | { kind: 'node'; node: GraphNode };

type GraphNavigationIntent = Pick<
  ReturnType<typeof resolveTargetNavigationIntent>,
  'displayState' | 'hashDocName' | 'hash'
>;

function getGraphNodeDisplayState({
  node,
  navigationIntentByNodeId,
}: {
  node: GraphNode;
  navigationIntentByNodeId: Map<string, { displayState: GraphDocDisplayState }>;
}): GraphDocDisplayState {
  if (node.kind !== 'doc') return 'doc';
  return navigationIntentByNodeId.get(node.id)?.displayState ?? 'doc';
}

function getGraphNodeInteractiveRadius({
  state,
  displayState,
  globalScale,
}: {
  state: GraphNodeVisualState;
  displayState: GraphDocDisplayState;
  globalScale: number;
}): number {
  const pointerRadius = getGraphNodePointerRadius(state, globalScale);
  if (displayState !== 'missing') return pointerRadius;
  return Math.max(pointerRadius, getGraphNodeCanvasRadius(state) + 2 / Math.max(globalScale, 0.01));
}

function getActiveGraphNodeCoords({
  nodes,
  activeDocName,
}: {
  nodes: GraphNode[];
  activeDocName: string;
}): { x: number; y: number } | null {
  const activeNode = nodes.find((node) => node.kind === 'doc' && node.docName === activeDocName) as
    | NodeObject<GraphNode>
    | undefined;
  if (typeof activeNode?.x !== 'number' || typeof activeNode?.y !== 'number') return null;
  return { x: activeNode.x, y: activeNode.y };
}

function shouldRunFinalSettle({
  fg,
  coords,
  dimensions,
}: {
  fg: ForceGraphMethods<NodeObject<GraphNode>> | undefined;
  coords: { x: number; y: number } | null;
  dimensions: { width: number; height: number };
}): boolean {
  if (!fg || !coords || dimensions.width <= 0 || dimensions.height <= 0) return false;

  const screen = fg.graph2ScreenCoords(coords.x, coords.y);
  const drift = Math.hypot(screen.x - dimensions.width / 2, screen.y - dimensions.height / 2);

  return drift >= FINAL_SETTLE_DRIFT_PX;
}

function maybeFocusActiveGraphNode({
  fg,
  nodes,
  activeDocName,
  zoom,
  focusKey,
  focusState,
  force = false,
  durationMs = FOCUS_ANIMATION_MS,
}: {
  fg: ForceGraphMethods<NodeObject<GraphNode>> | undefined;
  nodes: GraphNode[];
  activeDocName: string;
  zoom: number;
  focusKey: string;
  focusState: FocusState;
  force?: boolean;
  durationMs?: number;
}): FocusState {
  const now = Date.now();
  let nextState = focusState;

  if (nextState.key !== focusKey) {
    nextState = {
      key: focusKey,
      lastX: null,
      lastY: null,
      lastAt: 0,
    };
  } else if (!force && now - nextState.lastAt < FOCUS_RETRY_INTERVAL_MS) {
    return nextState;
  }

  const coords = getActiveGraphNodeCoords({
    nodes,
    activeDocName,
  });
  if (!coords) return nextState;

  const distance =
    nextState.lastX === null || nextState.lastY === null
      ? Number.POSITIVE_INFINITY
      : Math.hypot(coords.x - nextState.lastX, coords.y - nextState.lastY);

  if (!force && distance < FOCUS_RETRY_DISTANCE_PX && nextState.lastAt !== 0) {
    return {
      ...nextState,
      lastAt: now,
    };
  }

  if (!fg) return nextState;

  fg.centerAt(coords.x, coords.y, durationMs);
  if (Math.abs(fg.zoom() - zoom) > 0.01) {
    fg.zoom(zoom, durationMs);
  }

  return {
    key: focusKey,
    lastX: coords.x,
    lastY: coords.y,
    lastAt: now,
  };
}

function drawGraphLabelPlacements({
  ctx,
  placements,
  labelColor,
  chipColor,
  chipBorderColor,
}: {
  ctx: CanvasRenderingContext2D;
  placements: GraphLabelPlacement[];
  labelColor: string;
  chipColor: string;
  chipBorderColor: string;
}): void {
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';

  for (const placement of placements) {
    const width = placement.rect.right - placement.rect.left;
    const height = placement.rect.bottom - placement.rect.top;

    ctx.fillStyle = chipColor;
    ctx.fillRect(placement.rect.left, placement.rect.top, width, height);

    ctx.strokeStyle = chipBorderColor;
    ctx.lineWidth = 1;
    ctx.strokeRect(placement.rect.left, placement.rect.top, width, height);

    ctx.fillStyle = labelColor;
    ctx.fillText(placement.text, placement.textX, placement.textY);
  }
}

function getGraphNodeHitbox({
  node,
  fg,
  activeDocName,
  selectedNodeId,
  globalScale,
  displayState,
}: {
  node: NodeObject<GraphNode>;
  fg: ForceGraphMethods<NodeObject<GraphNode>>;
  activeDocName: string;
  selectedNodeId: string | null;
  globalScale: number;
  displayState: GraphDocDisplayState;
}): GraphNodeHitbox | null {
  if (typeof node.x !== 'number' || typeof node.y !== 'number') return null;

  const state = getGraphNodeVisualState(node, {
    activeDocName,
    selectedNodeId,
  });
  const screen = fg.graph2ScreenCoords(node.x, node.y);

  return {
    x: screen.x,
    y: screen.y,
    radiusPx: getGraphNodeInteractiveRadius({ state, displayState, globalScale }) * globalScale,
    state,
  };
}

function getLocalPointerPoint({
  clientX,
  clientY,
  container,
}: {
  clientX: number;
  clientY: number;
  container: HTMLElement;
}): { x: number; y: number } {
  const rect = container.getBoundingClientRect();
  return {
    x: clientX - rect.left,
    y: clientY - rect.top,
  };
}

function getGraphNodeAtPoint({
  point,
  fg,
  nodes,
  activeDocName,
  selectedNodeId,
  navigationIntentByNodeId,
}: {
  point: { x: number; y: number };
  fg: ForceGraphMethods<NodeObject<GraphNode>>;
  nodes: GraphNode[];
  activeDocName: string;
  selectedNodeId: string | null;
  navigationIntentByNodeId: Map<string, { displayState: GraphDocDisplayState }>;
}): GraphNode | null {
  const globalScale = fg.zoom();
  let closestNode: { node: GraphNode; distance: number } | null = null;

  for (const node of nodes as NodeObject<GraphNode>[]) {
    const displayState = getGraphNodeDisplayState({
      node,
      navigationIntentByNodeId,
    });
    const hitbox = getGraphNodeHitbox({
      node,
      fg,
      activeDocName,
      selectedNodeId,
      globalScale,
      displayState,
    });
    if (!hitbox) continue;

    const distance = Math.hypot(point.x - hitbox.x, point.y - hitbox.y);
    if (distance > hitbox.radiusPx) continue;
    if (closestNode !== null && distance >= closestNode.distance) continue;

    closestNode = { node, distance };
  }

  return closestNode?.node ?? null;
}

function getLinkEndpointCoords(
  endpoint: string | number | NodeObject<GraphNode> | undefined,
  fg: ForceGraphMethods<NodeObject<GraphNode>>,
): { x: number; y: number } | null {
  if (
    endpoint === undefined ||
    typeof endpoint === 'string' ||
    typeof endpoint === 'number' ||
    typeof endpoint.x !== 'number' ||
    typeof endpoint.y !== 'number'
  ) {
    return null;
  }

  return fg.graph2ScreenCoords(endpoint.x, endpoint.y);
}

function getDistanceToSegmentPx({
  point,
  start,
  end,
}: {
  point: { x: number; y: number };
  start: { x: number; y: number };
  end: { x: number; y: number };
}): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (dx === 0 && dy === 0) {
    return Math.hypot(point.x - start.x, point.y - start.y);
  }

  const projection = Math.max(
    0,
    Math.min(1, ((point.x - start.x) * dx + (point.y - start.y) * dy) / (dx * dx + dy * dy)),
  );
  const projectedX = start.x + projection * dx;
  const projectedY = start.y + projection * dy;
  return Math.hypot(point.x - projectedX, point.y - projectedY);
}

function isGraphLinkAtPoint({
  point,
  fg,
  links,
}: {
  point: { x: number; y: number };
  fg: ForceGraphMethods<NodeObject<GraphNode>>;
  links: GraphLink[];
}): boolean {
  const LINK_HITBOX_PX = 6;

  return (links as LinkObject<GraphNode, GraphLink>[]).some((link) => {
    const start = getLinkEndpointCoords(link.source, fg);
    const end = getLinkEndpointCoords(link.target, fg);
    if (!start || !end) return false;
    return getDistanceToSegmentPx({ point, start, end }) <= LINK_HITBOX_PX;
  });
}

function getGraphLinkEndpointDocName({
  endpoint,
  nodes,
}: {
  endpoint: string | number | NodeObject<GraphNode> | undefined;
  nodes: GraphNode[];
}): string | null {
  if (endpoint === undefined || typeof endpoint === 'number') {
    return null;
  }

  if (typeof endpoint === 'string') {
    const node = nodes.find(
      (candidate): candidate is GraphNode & { kind: 'doc' } =>
        candidate.kind === 'doc' && candidate.id === endpoint,
    );
    return node?.docName ?? null;
  }

  if (endpoint.kind === 'doc') {
    return endpoint.docName;
  }

  return null;
}

function applyGraphNodeClick({
  node,
  docClickBehavior,
  documentIndex,
  navigationIntent,
  onSelectNode,
  onDestinationRequested,
  newWindow = false,
}: {
  node: GraphNode;
  docClickBehavior: GraphDocClickBehavior;
  documentIndex: DocumentIndex;
  navigationIntent?: GraphNavigationIntent;
  onSelectNode?: (selection: GraphNodeSelection) => void;
  onDestinationRequested?: (docName: string) => void;
  newWindow?: boolean;
}): void {
  const action = resolveGraphNodeClickAction(
    node,
    navigationIntent?.displayState === 'missing' && onSelectNode !== undefined
      ? 'select'
      : docClickBehavior,
    documentIndex,
    navigationIntent,
  );

  if (action.kind === 'external') {
    openWebNode(action.url, newWindow);
    return;
  }

  if (action.kind === 'navigate') {
    onDestinationRequested?.(action.docName);
    pushRoute(action.hash);
    return;
  }

  if (action.kind === 'unresolved') return;

  onSelectNode?.(action.selection);
}

function handleGraphPointerTapTarget({
  target,
  docClickBehavior,
  documentIndex,
  navigationIntentByNodeId,
  selectedNodeId,
  onSelectNode,
  onDestinationRequested,
  onBackgroundClick,
  button,
  newWindow,
}: {
  target: GraphPointerTarget;
  docClickBehavior: GraphDocClickBehavior;
  documentIndex: DocumentIndex;
  navigationIntentByNodeId: Map<string, GraphNavigationIntent>;
  selectedNodeId: string | null;
  onSelectNode?: (selection: GraphNodeSelection) => void;
  onDestinationRequested?: (docName: string) => void;
  onBackgroundClick?: () => void;
  button: number;
  newWindow: boolean;
}): void {
  if (button === MIDDLE_BUTTON) {
    if (target.kind === 'node' && target.node.kind === 'external')
      openWebNode(target.node.url, true);
    return;
  }

  if (target.kind === 'background' || target.kind === 'link') {
    onBackgroundClick?.();
    return;
  }

  if (
    docClickBehavior === 'select' &&
    selectedNodeId !== null &&
    target.node.id === selectedNodeId
  ) {
    onBackgroundClick?.();
    return;
  }

  applyGraphNodeClick({
    node: target.node,
    docClickBehavior,
    documentIndex,
    navigationIntent: navigationIntentByNodeId.get(target.node.id),
    onSelectNode,
    onDestinationRequested,
    newWindow,
  });
}

const MIDDLE_BUTTON = 1;

function isTapPointer(event: { isPrimary: boolean; button: number }): boolean {
  return event.isPrimary && (event.button === 0 || event.button === MIDDLE_BUTTON);
}

type GraphFailure = { kind: 'building' } | { kind: 'error'; message: string };
type GraphDocumentMetadata = Pick<
  Extract<GraphNode, { kind: 'doc' }>,
  'cluster' | 'category' | 'tags'
>;

export function GraphView({
  activeDocName,
  selectedNodeId = null,
  isExpanded = false,
  showUrlNodes = true,
  skillVisibility = 'all',
  className = '',
  docClickBehavior = 'navigate',
  onSelectNode,
  onDestinationRequested,
  onBackgroundClick,
  onActivateSelection,
  onStatsChange,
  onClustersChange,
  palette,
}: {
  activeDocName: string;
  selectedNodeId?: string | null;
  isExpanded?: boolean;
  showUrlNodes?: boolean;
  skillVisibility?: GraphSkillVisibility;
  className?: string;
  docClickBehavior?: GraphDocClickBehavior;
  onSelectNode?: (selection: GraphNodeSelection) => void;
  onDestinationRequested?: (docName: string) => void;
  onBackgroundClick?: () => void;
  onActivateSelection?: () => void;
  onStatsChange?: (nodes: number, links: number, loading: boolean) => void;
  onClustersChange?: (clusters: string[]) => void;
  palette: GraphPalette;
}) {
  const [graphData, setGraphData] = useState<GraphData>({ nodes: [], links: [] });
  const [documentMetadataById, setDocumentMetadataById] = useState(
    () => new Map<string, GraphDocumentMetadata>(),
  );
  const lastSigRef = useRef({ nodes: '', links: '', metadata: '' });
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<GraphFailure | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const [keyboardNodeId, setKeyboardNodeId] = useState<string | null>(selectedNodeId);
  const [followedSelection, setFollowedSelection] = useState(selectedNodeId);
  if (followedSelection !== selectedNodeId) {
    setFollowedSelection(selectedNodeId);
    if (selectedNodeId !== null) setKeyboardNodeId(selectedNodeId);
    else if (keyboardNodeId === followedSelection) setKeyboardNodeId(null);
  }
  const focusedByPointerRef = useRef(false);
  const keyboardListboxRef = useRef<HTMLDivElement | null>(null);
  const [awaitsFirstNode, setAwaitsFirstNode] = useState(false);
  const keyboardHintId = useId();
  const fileHintId = useId();
  const optionIdBase = useId();
  const fgRef = useRef<ForceGraphMethods<NodeObject<GraphNode>> | undefined>(undefined);
  const focusStateRef = useRef<FocusState>({ key: '', lastX: null, lastY: null, lastAt: 0 });
  const backgroundPointerRef = useRef<BackgroundPointerState | null>(null);
  const graphNodesRef = useRef<GraphNode[]>(graphData.nodes);
  const simulationSettledRef = useRef(false);
  const [dimensions, setDimensions] = useState({ width: 320, height: 400 });
  const { t } = useLingui();
  const { resolvedTheme } = useTheme();
  const reducedMotion = useReducedMotion();
  const focusDurationMs = reducedMotion ? 0 : FOCUS_ANIMATION_MS;
  const nodeBirthMs = reducedMotion ? 0 : NODE_BIRTH_MS;
  const linkBirthMs = reducedMotion ? 0 : LINK_BIRTH_MS;
  const {
    folderPaths,
    filePaths,
    assetPaths,
    documentIndex,
    listed: pageListed,
    loading: pageListLoading,
    pages,
    pagesBySlug,
    pagesByBasename,
  } = usePageList();
  const focusPath =
    isExpanded || !activeDocName
      ? null
      : !pageListLoading ||
          isKnownPageOrTextDocName({ pages, filePaths, assetPaths }, activeDocName)
        ? linkedFilePath(activeDocName, { documentIndex, assetPaths })
        : undefined;

  useEffect(() => {
    if (focusPath === undefined) {
      setLoading(true);
      return;
    }
    const focus = focusPath === null ? null : { path: focusPath, degrees: 2 };
    let cancelled = false;
    let latestRequestId = 0;
    let retryTimer: number | undefined;
    const freshness = createFreshness(BRAIN_CHANGES);
    const recovery = createConnectivityRetry(() => void load());

    async function load() {
      window.clearTimeout(retryTimer);
      const requestId = latestRequestId + 1;
      latestRequestId = requestId;
      const stamp = stampFetch();
      try {
        const graph = await readLinkGraph(focus);
        if (cancelled || requestId !== latestRequestId) return;
        const nextNodes = graph.nodes;
        const nextLinks = graph.links;
        const metadata = nextNodes.flatMap((node) => {
          if (node.kind !== 'doc') return [];
          const { id, cluster, category, tags } = node;
          return [[id, { cluster, category, tags }]] as const;
        });
        const nextSignatures = {
          nodes: buildGraphNodeSignature(nextNodes),
          links: buildGraphLinkSignature(nextLinks),
          metadata: JSON.stringify(metadata),
        };
        const previousSignatures = lastSigRef.current;
        lastSigRef.current = nextSignatures;
        if (nextSignatures.metadata !== previousSignatures.metadata) {
          setDocumentMetadataById(new Map(metadata));
        }
        if (
          nextSignatures.nodes !== previousSignatures.nodes ||
          nextSignatures.links !== previousSignatures.links
        ) {
          const layoutNodes = nextNodes.map((node) => {
            if (node.kind !== 'doc') return node;
            const { cluster: _cluster, category: _category, tags: _tags, ...layoutNode } = node;
            return layoutNode;
          });
          setGraphData((previous) =>
            reconcileGraphData(
              previous,
              {
                nodes: layoutNodes,
                links: nextLinks,
              },
              Date.now(),
            ),
          );
        }
        freshness.confirm(stamp);
        recovery.succeeded();
        setFailure(null);
        setLoading(false);
      } catch (err) {
        if (cancelled || requestId !== latestRequestId) return;
        freshness.invalidate();
        const buildingWaitMs = linkIndexBuildingWaitMs(err);
        if (buildingWaitMs === undefined) {
          if (isCloudNetworkError(err)) recovery.failed();
          setFailure({
            kind: 'error',
            message: cloudLoadErrorMessage(err, t`Failed to load graph`),
          });
          setLoading(false);
        } else {
          retryTimer = window.setTimeout(() => void load(), buildingWaitMs);
          setFailure({ kind: 'building' });
          setLoading(true);
        }
      }
    }

    setLoading(true);
    void load();
    const unsubscribeReturn = refreshOnReturn(freshness, () => void load());
    const unsubscribe = subscribeToDocumentsChanged((channels) => {
      if (channels.includes('files') || channels.includes('graph')) {
        void load();
      }
    });

    return () => {
      cancelled = true;
      window.clearTimeout(retryTimer);
      recovery.dispose();
      unsubscribeReturn();
      unsubscribe();
    };
  }, [focusPath, t]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const ro = new ResizeObserver(([entry]) => {
      const { width, height } = entry.contentRect;
      if (width > 0 && height > 0) {
        setDimensions({ width: Math.floor(width), height: Math.floor(height) });
      }
    });
    ro.observe(container);
    return () => ro.disconnect();
  }, []);

  const isDark = resolvedTheme === 'dark';
  const bgColor = palette.background;
  const defaultNodeColor = palette.muted;
  const activeNodeColor = palette.primary;
  const selectedNodeColor = palette.success;
  const activeSelectedNodeColor = palette.folder;
  const externalNodeColor = palette.warning;
  const folderNodeColor = palette.folder;
  const missingNodeColor = palette.destructive;
  const edgeBaseAlpha = isDark ? 0.28 : 0.33;
  const edgeColor = withAlpha(palette.muted, edgeBaseAlpha);
  const labelColor = palette.foreground;
  const activeNodeRingColor = withAlpha(palette.primary, isDark ? 0.45 : 0.3);
  const folderNodeRingColor = withAlpha(palette.folder, isDark ? 0.38 : 0.22);
  const missingNodeRingColor = withAlpha(palette.destructive, isDark ? 0.58 : 0.38);
  const selectedNodeRingColor = withAlpha(palette.success, isDark ? 0.5 : 0.3);
  const activeSelectedNodeRingColor = withAlpha(palette.folder, isDark ? 0.5 : 0.35);
  const labelChipColor = withAlpha(palette.background, isDark ? 0.92 : 0.94);
  const labelChipBorderColor = withAlpha(palette.foreground, 0.08);
  const focusZoom = isExpanded ? 1.6 : 2.35;
  const maxLabelWidthPx = isExpanded ? 220 : 150;
  const maxVisibleLabels = isExpanded ? 10 : 18;

  const urlFilteredData: GraphData = showUrlNodes
    ? graphData
    : (() => {
        const externalNodeIds = new Set(
          graphData.nodes.filter((n) => n.kind === 'external').map((n) => n.id),
        );
        return {
          nodes: graphData.nodes.filter((n) => n.kind !== 'external'),
          links: graphData.links.filter((link) => {
            const srcId = getGraphLinkEndpointId(link.source);
            const tgtId = getGraphLinkEndpointId(link.target);
            return !externalNodeIds.has(srcId) && !externalNodeIds.has(tgtId);
          }),
        };
      })();

  const nextDisplayData = filterGraphSkillNodes(urlFilteredData, skillVisibility, selectedNodeId);
  const [displayData, setDisplayData] = useState(nextDisplayData);
  if (!haveSameGraphObjects(displayData, nextDisplayData)) {
    setDisplayData(nextDisplayData);
  }

  const keyboardOrder = graphKeyboardOrder(displayData.nodes);
  const markedNode = displayData.nodes.find((node) => node.id === keyboardNodeId);
  const markedNodeId = markedNode?.id ?? null;
  const markedPosition = markedNode === undefined ? -1 : keyboardOrder.indexOf(markedNode);
  const markedOpensFile =
    markedNode?.kind === 'external' && isShownBrainFileAddress(markedNode.url);
  const tapNode = (node: GraphNode, behavior: GraphDocClickBehavior, newWindow = false) =>
    applyGraphNodeClick({
      node,
      docClickBehavior: behavior,
      documentIndex,
      navigationIntent: navigationIntentByNodeId.get(node.id),
      onSelectNode,
      onDestinationRequested,
      newWindow,
    });
  const markNode = (next: GraphNode) => {
    setKeyboardNodeId(next.id);
    if (docClickBehavior === 'select') tapNode(next, 'select');
    else if (selectedNodeId !== null && selectedNodeId !== next.id) onBackgroundClick?.();
  };
  const bringIntoView = (node: GraphNode) => {
    const { x, y } = node as NodeObject<GraphNode>;
    if (x !== undefined && y !== undefined)
      fgRef.current?.centerAt(x, y, prefersReducedMotion() ? 0 : FOCUS_ANIMATION_MS);
  };
  const chooseNode = (next: GraphNode, listbox: HTMLDivElement) => {
    keyboardListboxRef.current = listbox;
    markNode(next);
    bringIntoView(next);
  };
  const firstKeyboardNode = keyboardOrder[0];
  const onGraphFocus = (event: FocusEvent<HTMLDivElement>) => {
    const byPointer = focusedByPointerRef.current;
    focusedByPointerRef.current = false;
    if (event.target !== event.currentTarget || byPointer) return;
    keyboardListboxRef.current = event.currentTarget;
    if (markedNode !== undefined) bringIntoView(markedNode);
    else if (firstKeyboardNode === undefined) setAwaitsFirstNode(true);
    else chooseNode(firstKeyboardNode, event.currentTarget);
  };
  const onGraphKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget || event.altKey) return;
    const step = graphKeyStep(event.key);
    if (step !== undefined) {
      event.preventDefault();
      const next = graphNodeAfter(keyboardOrder, markedNodeId, step);
      if (next !== undefined) chooseNode(next, event.currentTarget);
      return;
    }
    if (event.key === 'Escape') {
      setAwaitsFirstNode(false);
      if (markedNodeId === null) return;
      event.preventDefault();
      setKeyboardNodeId(null);
      onBackgroundClick?.();
      return;
    }
    if ((event.key !== 'Enter' && event.key !== ' ') || markedNode === undefined) return;
    event.preventDefault();
    if (markedNode.kind === 'external')
      openWebNode(markedNode.url, event.metaKey || event.ctrlKey || event.shiftKey);
    else if (onActivateSelection !== undefined && selectedNodeId === markedNode.id)
      onActivateSelection();
    else tapNode(markedNode, 'navigate');
  };

  const awaitingGraph = displayData.nodes.length === 0 && loading;
  const layoutNodes = displayData.nodes as GraphLabelLayoutNode[];
  const layoutLinks = displayData.links as GraphLabelLayoutLink[];
  const labelDescriptors = buildGraphLabelDescriptors(displayData.nodes);
  const focusKey = `${activeDocName}|${focusZoom}`;
  const navigationIntentByNodeId = new Map(
    graphData.nodes.flatMap((node) => {
      if (node.kind !== 'doc') return [];
      const navigationIntent = serverDisplayIntent(
        node,
        { listed: !pageListLoading && pageListed, pages },
        () =>
          pageListLoading || !pageListed
            ? {
                displayState: 'doc' as const,
                hashDocName: node.docName,
                hash: null,
              }
            : resolveTargetNavigationIntent(node.docName, {
                pages,
                folderPaths,
                pagesBySlug,
                pagesByBasename,
              }),
      );
      return [[node.id, navigationIntent] as const];
    }),
  );
  const keyboardListbox = (): HTMLDivElement | null => {
    const listbox = keyboardListboxRef.current;
    return listbox?.isConnected && document.activeElement === listbox ? listbox : null;
  };
  const chooseArrivedNode = useEffectEvent((first: GraphNode) => {
    setAwaitsFirstNode(false);
    const listbox = keyboardListbox();
    if (listbox !== null && markedNode === undefined) chooseNode(first, listbox);
  });
  const keepKeyboardNodeInView = (settled: boolean): boolean => {
    if (keyboardListbox() === null) return false;
    const chosen = markedNode as NodeObject<GraphNode> | undefined;
    if (typeof chosen?.x !== 'number' || typeof chosen.y !== 'number') return false;
    const coords = { x: chosen.x, y: chosen.y };
    const sized = dimensions.width > 0 && dimensions.height > 0;
    if (settled || !sized || shouldRunFinalSettle({ fg: fgRef.current, coords, dimensions }))
      fgRef.current?.centerAt(coords.x, coords.y, settled ? focusDurationMs : 0);
    return true;
  };
  useEffect(() => {
    if (awaitsFirstNode && firstKeyboardNode !== undefined) chooseArrivedNode(firstKeyboardNode);
  }, [awaitsFirstNode, firstKeyboardNode]);

  useEffect(() => {
    onStatsChange?.(displayData.nodes.length, displayData.links.length, loading);
  }, [displayData, loading, onStatsChange]);

  useEffect(() => {
    if (!onClustersChange) return;
    const seen = new Set<string>();
    for (const { cluster } of documentMetadataById.values()) {
      if (cluster) {
        seen.add(cluster);
      }
    }
    onClustersChange(Array.from(seen).sort());
  }, [documentMetadataById, onClustersChange]);

  useEffect(() => {
    graphNodesRef.current = graphData.nodes;
  }, [graphData.nodes]);

  useEffect(() => {
    focusStateRef.current = {
      key: focusKey,
      lastX: null,
      lastY: null,
      lastAt: 0,
    };
    const animationFrame = window.requestAnimationFrame(() => {
      focusStateRef.current = maybeFocusActiveGraphNode({
        fg: fgRef.current,
        nodes: graphNodesRef.current,
        activeDocName,
        zoom: focusZoom,
        focusKey,
        focusState: focusStateRef.current,
        force: true,
        durationMs: prefersReducedMotion() ? 0 : FOCUS_ANIMATION_MS,
      });
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, [focusKey, activeDocName, focusZoom]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;

    const harness = {
      clickDoc(docName: string) {
        const node = displayData.nodes.find(
          (candidate): candidate is GraphNode & { kind: 'doc' } =>
            candidate.kind === 'doc' && candidate.docName === docName,
        );
        if (!node) return false;
        applyGraphNodeClick({
          node,
          docClickBehavior,
          documentIndex,
          navigationIntent: navigationIntentByNodeId.get(node.id),
          onSelectNode,
          onDestinationRequested,
        });
        return true;
      },
      clickBackground() {
        if (!onBackgroundClick) return false;
        onBackgroundClick();
        return true;
      },
      clickExternal(url: string) {
        const node = displayData.nodes.find(
          (candidate): candidate is GraphNode & { kind: 'external' } =>
            candidate.kind === 'external' && candidate.url === url,
        );
        if (!node) return false;
        applyGraphNodeClick({
          node,
          docClickBehavior,
          documentIndex,
          navigationIntent: navigationIntentByNodeId.get(node.id),
          onSelectNode,
        });
        return true;
      },
      getNodeVisualState(docName: string) {
        const node = displayData.nodes.find(
          (candidate): candidate is GraphNode & { kind: 'doc' } =>
            candidate.kind === 'doc' && candidate.docName === docName,
        );
        if (!node) return null;
        return getGraphNodeVisualState(node, {
          activeDocName,
          selectedNodeId,
        });
      },
      getNodeClickPoint(nodeKey: string) {
        const fg = fgRef.current;
        if (!fg) return null;

        const node = displayData.nodes.find(
          (candidate): candidate is NodeObject<GraphNode> =>
            ('docName' in candidate && candidate.docName === nodeKey) ||
            ('url' in candidate && candidate.url === nodeKey) ||
            candidate.id === nodeKey,
        );
        if (!node) return null;

        const hitbox = getGraphNodeHitbox({
          node,
          fg,
          activeDocName,
          selectedNodeId,
          globalScale: fg.zoom(),
          displayState: getGraphNodeDisplayState({
            node,
            navigationIntentByNodeId,
          }),
        });
        if (!hitbox) return null;

        return {
          x: hitbox.x,
          y: hitbox.y,
        };
      },
      getLayoutMetrics() {
        return {
          graphHeight:
            containerRef.current
              ?.querySelector<HTMLElement>('[role="listbox"]')
              ?.getBoundingClientRect().height ?? 0,
          containerHeight: containerRef.current?.getBoundingClientRect().height ?? 0,
          availableHeight: containerRef.current?.parentElement?.getBoundingClientRect().height ?? 0,
        };
      },
      isSimulationSettled() {
        return simulationSettledRef.current;
      },
      getLinkClickPoint(sourceDocName: string, targetDocName: string) {
        const fg = fgRef.current;
        if (!fg) return null;

        const link = (displayData.links as LinkObject<GraphNode, GraphLink>[]).find((candidate) => {
          const source = getGraphLinkEndpointDocName({
            endpoint: candidate.source,
            nodes: displayData.nodes,
          });
          const target = getGraphLinkEndpointDocName({
            endpoint: candidate.target,
            nodes: displayData.nodes,
          });
          return source === sourceDocName && target === targetDocName;
        });
        if (!link) return null;

        const sourceNode =
          typeof link.source === 'object' && link.source !== null ? link.source : undefined;
        const targetNode =
          typeof link.target === 'object' && link.target !== null ? link.target : undefined;
        if (!sourceNode || !targetNode) return null;

        const sourceHitbox = getGraphNodeHitbox({
          node: sourceNode,
          fg,
          activeDocName,
          selectedNodeId,
          globalScale: fg.zoom(),
          displayState: getGraphNodeDisplayState({
            node: sourceNode,
            navigationIntentByNodeId,
          }),
        });
        const targetHitbox = getGraphNodeHitbox({
          node: targetNode,
          fg,
          activeDocName,
          selectedNodeId,
          globalScale: fg.zoom(),
          displayState: getGraphNodeDisplayState({
            node: targetNode,
            navigationIntentByNodeId,
          }),
        });
        if (!sourceHitbox || !targetHitbox) return null;

        const dx = targetHitbox.x - sourceHitbox.x;
        const dy = targetHitbox.y - sourceHitbox.y;
        const length = Math.hypot(dx, dy);
        if (length === 0) return null;

        const sourceOffset = sourceHitbox.radiusPx + 8;
        const targetOffset = targetHitbox.radiusPx + 8;
        const usableLength = Math.max(length - sourceOffset - targetOffset, 0);
        const distanceFromSource = sourceOffset + usableLength / 2;
        const unitX = dx / length;
        const unitY = dy / length;

        return {
          x: sourceHitbox.x + unitX * distanceFromSource,
          y: sourceHitbox.y + unitY * distanceFromSource,
        };
      },
    };

    window.__graphHarness = harness;
    return () => {
      if (window.__graphHarness === harness) {
        delete window.__graphHarness;
      }
    };
  }, [
    activeDocName,
    docClickBehavior,
    displayData.links,
    displayData.nodes,
    documentIndex,
    navigationIntentByNodeId,
    onBackgroundClick,
    onSelectNode,
    onDestinationRequested,
    selectedNodeId,
  ]);

  return (
    <div
      ref={containerRef}
      data-graph-view=""
      className={cn('relative h-full min-h-0 overflow-hidden', className)}
      onPointerCancel={() => {
        backgroundPointerRef.current = null;
      }}
      onPointerDownCapture={(event) => {
        if (!isTapPointer(event)) {
          backgroundPointerRef.current = null;
          return;
        }
        backgroundPointerRef.current = {
          pointerId: event.pointerId,
          button: event.button,
          clientX: event.clientX,
          clientY: event.clientY,
          target: (() => {
            const container = containerRef.current;
            const fg = fgRef.current;
            if (!container || !fg) {
              return { kind: 'background' } satisfies GraphPointerTarget;
            }

            const point = getLocalPointerPoint({
              clientX: event.clientX,
              clientY: event.clientY,
              container,
            });
            const node = getGraphNodeAtPoint({
              point,
              fg,
              nodes: displayData.nodes,
              activeDocName,
              selectedNodeId,
              navigationIntentByNodeId,
            });
            if (node) {
              return { kind: 'node', node } satisfies GraphPointerTarget;
            }
            if (
              isGraphLinkAtPoint({
                point,
                fg,
                links: displayData.links,
              })
            ) {
              return { kind: 'link' } satisfies GraphPointerTarget;
            }
            return { kind: 'background' } satisfies GraphPointerTarget;
          })(),
        };
      }}
      onPointerUpCapture={(event) => {
        if (!isTapPointer(event)) {
          backgroundPointerRef.current = null;
          return;
        }

        const pointerDown = backgroundPointerRef.current;
        backgroundPointerRef.current = null;
        if (
          !pointerDown ||
          pointerDown.pointerId !== event.pointerId ||
          pointerDown.button !== event.button
        )
          return;

        const travelPx = Math.hypot(
          event.clientX - pointerDown.clientX,
          event.clientY - pointerDown.clientY,
        );
        if (travelPx > BACKGROUND_CLICK_TOLERANCE_PX) return;

        handleGraphPointerTapTarget({
          target: pointerDown.target,
          docClickBehavior,
          documentIndex,
          navigationIntentByNodeId,
          selectedNodeId,
          onSelectNode,
          onDestinationRequested,
          onBackgroundClick,
          button: event.button,
          newWindow: asksForNewWindow(event),
        });
      }}
    >
      {failure?.kind === 'error' ? (
        <p className="p-4 text-sm text-destructive">{failure.message}</p>
      ) : failure?.kind === 'building' ? (
        <p role="status" className="flex items-center gap-2 p-4 text-sm text-muted-foreground">
          <Spinner aria-hidden="true" className="size-4" />
          <Trans>Preparing graph</Trans>
        </p>
      ) : displayData.nodes.length === 0 && !loading ? (
        <p className="p-4 text-sm text-muted-foreground">
          <Trans>No links yet. Add wiki links or markdown links to build a graph.</Trans>
        </p>
      ) : (
        <>
          {awaitingGraph ? (
            <p
              role="status"
              className="pointer-events-none absolute inset-x-0 top-0 flex items-center gap-2 p-4 text-sm text-muted-foreground"
            >
              <Spinner aria-hidden="true" className="size-4" />
              <Trans>Loading graph</Trans>
            </p>
          ) : null}
          <span id={keyboardHintId} className="sr-only">
            <Trans>Use the arrow keys to move between items, and Enter to open one.</Trans>
          </span>
          {markedOpensFile ? (
            <span id={fileHintId} className="sr-only">
              {t`Open this file in its default app, or show it in its folder.`}
            </span>
          ) : null}
          <div
            className="h-full min-h-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset forced-colors:focus-visible:outline-2 forced-colors:focus-visible:outline-solid forced-colors:focus-visible:-outline-offset-2"
            role="listbox"
            aria-busy={awaitingGraph}
            aria-label={t`Graph visualization of document links`}
            aria-describedby={keyboardHintId}
            aria-activedescendant={
              markedNode === undefined ? undefined : `${optionIdBase}-${markedPosition}`
            }
            tabIndex={0}
            onPointerDownCapture={() => {
              focusedByPointerRef.current = true;
              keyboardListboxRef.current = null;
              setAwaitsFirstNode(false);
            }}
            onFocus={onGraphFocus}
            onBlur={() => {
              focusedByPointerRef.current = false;
              keyboardListboxRef.current = null;
              setAwaitsFirstNode(false);
            }}
            onKeyDown={onGraphKeyDown}
          >
            {markedNode === undefined ? null : (
              <span
                key={markedNode.id}
                id={`${optionIdBase}-${markedPosition}`}
                role="option"
                aria-selected="true"
                aria-setsize={displayData.nodes.length}
                aria-posinset={markedPosition + 1}
                aria-describedby={markedOpensFile ? fileHintId : undefined}
                tabIndex={-1}
                className="sr-only"
              >
                {markedNode.label}
              </span>
            )}
            <ForceGraph2D
              ref={fgRef}
              graphData={displayData}
              warmupTicks={reducedMotion ? GRAPH_SETTLE_TICKS : 0}
              cooldownTicks={reducedMotion ? 0 : GRAPH_SETTLE_TICKS}
              autoPauseRedraw
              d3AlphaDecay={0.0228}
              d3VelocityDecay={0.4}
              onEngineTick={() => {
                simulationSettledRef.current = false;
                if (keepKeyboardNodeInView(false)) return;
                focusStateRef.current = maybeFocusActiveGraphNode({
                  fg: fgRef.current,
                  nodes: graphData.nodes,
                  activeDocName,
                  zoom: focusZoom,
                  focusKey,
                  focusState: focusStateRef.current,
                  durationMs: focusDurationMs,
                });
              }}
              onEngineStop={() => {
                simulationSettledRef.current = true;
                if (keepKeyboardNodeInView(true)) return;
                const coords = getActiveGraphNodeCoords({
                  nodes: graphData.nodes,
                  activeDocName,
                });
                const needsInitialFocus =
                  focusStateRef.current.key !== focusKey || focusStateRef.current.lastX === null;
                if (
                  needsInitialFocus ||
                  shouldRunFinalSettle({
                    fg: fgRef.current,
                    coords,
                    dimensions,
                  })
                ) {
                  focusStateRef.current = maybeFocusActiveGraphNode({
                    fg: fgRef.current,
                    nodes: graphData.nodes,
                    activeDocName,
                    zoom: focusZoom,
                    focusKey,
                    focusState: focusStateRef.current,
                    force: true,
                    durationMs: focusDurationMs,
                  });
                }
              }}
              width={dimensions.width}
              height={dimensions.height}
              backgroundColor={bgColor}
              nodeId="id"
              nodeLabel={(node: NodeObject<GraphNode>) => {
                const labeledNode =
                  node.kind === 'doc' ? { ...node, ...documentMetadataById.get(node.id) } : node;
                return getGraphNodeTooltipLabel(labeledNode, {
                  displayState: getGraphNodeDisplayState({
                    node,
                    navigationIntentByNodeId,
                  }),
                });
              }}
              nodeRelSize={4}
              nodeVal={(node: NodeObject<GraphNode>) => {
                const state = getGraphNodeVisualState(node, {
                  activeDocName,
                  selectedNodeId: markedNodeId,
                });

                if (state === 'active-selected') return 20;
                if (state === 'active') return 18;
                if (state === 'selected' || state === 'external-selected') return 12;
                return 6;
              }}
              nodeCanvasObjectMode={() => 'replace'}
              nodeCanvasObject={(
                node: NodeObject<GraphNode>,
                ctx: CanvasRenderingContext2D,
                globalScale: number,
              ) => {
                if (typeof node.x !== 'number' || typeof node.y !== 'number') return;

                const state = getGraphNodeVisualState(node, {
                  activeDocName,
                  selectedNodeId: markedNodeId,
                });
                const displayState = getGraphNodeDisplayState({
                  node,
                  navigationIntentByNodeId,
                });
                const isFolderTarget = displayState === 'folder';
                const isMissingTarget = displayState === 'missing';
                const nodeRadius = getGraphNodeCanvasRadius(state);
                const pointerRadius = getGraphNodeInteractiveRadius({
                  state,
                  displayState,
                  globalScale,
                });

                const docCluster =
                  node.kind === 'doc' ? documentMetadataById.get(node.id)?.cluster : undefined;
                const clusterFill = docCluster
                  ? clusterColor(docCluster, palette.clusters)
                  : defaultNodeColor;
                const fill =
                  state === 'active'
                    ? activeNodeColor
                    : state === 'active-selected'
                      ? activeSelectedNodeColor
                      : state === 'external' || state === 'external-selected'
                        ? externalNodeColor
                        : isMissingTarget
                          ? missingNodeColor
                          : state === 'selected'
                            ? selectedNodeColor
                            : isFolderTarget
                              ? folderNodeColor
                              : clusterFill;

                const birth = birthProgress(node.bornAt, Date.now(), nodeBirthMs);
                const drawRadius = nodeRadius * (0.4 + 0.6 * birth);

                ctx.save();
                ctx.globalAlpha = birth;

                if (birth < 1) {
                  const haloRadius =
                    drawRadius + (nodeRadius * 1.4 * (1 - birth) + 2 / globalScale);
                  ctx.beginPath();
                  ctx.arc(node.x, node.y, haloRadius, 0, 2 * Math.PI, false);
                  ctx.globalAlpha = 0.4 * (1 - birth);
                  ctx.fillStyle = fill;
                  ctx.fill();
                  ctx.globalAlpha = birth;
                }

                ctx.beginPath();
                ctx.arc(node.x, node.y, drawRadius, 0, 2 * Math.PI, false);
                ctx.fillStyle = fill;
                ctx.fill();

                if (pointerRadius > nodeRadius) {
                  ctx.beginPath();
                  ctx.arc(node.x, node.y, pointerRadius, 0, 2 * Math.PI, false);
                  ctx.strokeStyle = isMissingTarget
                    ? missingNodeRingColor
                    : state === 'active'
                      ? activeNodeRingColor
                      : state === 'selected' || state === 'external-selected'
                        ? selectedNodeRingColor
                        : activeSelectedNodeRingColor;
                  ctx.lineWidth = isMissingTarget ? 1.75 / globalScale : 2 / globalScale;
                  ctx.setLineDash(isMissingTarget ? [3 / globalScale, 2 / globalScale] : []);
                  ctx.stroke();
                  ctx.setLineDash([]);
                } else if (isFolderTarget) {
                  ctx.beginPath();
                  ctx.arc(node.x, node.y, drawRadius + 2 / globalScale, 0, 2 * Math.PI, false);
                  ctx.strokeStyle = folderNodeRingColor;
                  ctx.lineWidth = 1.5 / globalScale;
                  ctx.stroke();
                }
                ctx.restore();
              }}
              nodePointerAreaPaint={(
                node: NodeObject<GraphNode>,
                color: string,
                ctx: CanvasRenderingContext2D,
                globalScale: number,
              ) => {
                if (typeof node.x !== 'number' || typeof node.y !== 'number') return;
                const state = getGraphNodeVisualState(node, {
                  activeDocName,
                  selectedNodeId: markedNodeId,
                });
                const displayState = getGraphNodeDisplayState({
                  node,
                  navigationIntentByNodeId,
                });
                ctx.beginPath();
                ctx.arc(
                  node.x,
                  node.y,
                  getGraphNodeInteractiveRadius({
                    state,
                    displayState,
                    globalScale,
                  }),
                  0,
                  2 * Math.PI,
                  false,
                );
                ctx.fillStyle = color;
                ctx.fill();
              }}
              onRenderFramePost={(ctx: CanvasRenderingContext2D, globalScale: number) => {
                if (globalScale < 1.8) return;

                const fg = fgRef.current;
                if (!fg) return;

                ctx.save();
                const pxRatio = window.devicePixelRatio || 1;
                ctx.setTransform(pxRatio, 0, 0, pxRatio, 0, 0);
                ctx.font = '10px system-ui, sans-serif';

                const labelNowMs = Date.now();
                const bornLayoutNodes = layoutNodes.filter(
                  (node) =>
                    birthProgress((node as GraphNode).bornAt, labelNowMs, nodeBirthMs) >=
                    LABEL_MIN_BIRTH,
                );
                const placements = planGraphLabels({
                  nodes: bornLayoutNodes,
                  links: layoutLinks,
                  activeDocName,
                  viewport: dimensions,
                  maxLabels: maxVisibleLabels,
                  maxLabelWidthPx,
                  labelDescriptors,
                  measureTextWidthPx: (text) => ctx.measureText(text).width,
                  projectToScreen: (x, y) => fg.graph2ScreenCoords(x, y),
                  getNodeRadiusPx: (node) => {
                    const state = getGraphNodeVisualState(node, {
                      activeDocName,
                      selectedNodeId: markedNodeId,
                    });
                    const displayState = getGraphNodeDisplayState({
                      node,
                      navigationIntentByNodeId,
                    });
                    return (
                      getGraphNodeInteractiveRadius({
                        state,
                        displayState,
                        globalScale,
                      }) *
                        globalScale +
                      4
                    );
                  },
                });

                drawGraphLabelPlacements({
                  ctx,
                  placements,
                  labelColor,
                  chipColor: labelChipColor,
                  chipBorderColor: labelChipBorderColor,
                });
                ctx.restore();
              }}
              linkColor={(link: LinkObject<GraphNode, GraphLink>) => {
                const born = birthProgress(
                  (link as { bornAt?: number }).bornAt,
                  Date.now(),
                  linkBirthMs,
                );
                if (born >= 1) return edgeColor;
                return withAlpha(palette.muted, edgeBaseAlpha * born);
              }}
              linkDirectionalArrowLength={3}
              linkDirectionalArrowRelPos={1}
              linkWidth={1}
              showPointerCursor={(obj) => Boolean(obj && 'kind' in obj)}
              onNodeClick={() => undefined}
            />
          </div>
        </>
      )}
    </div>
  );
}
