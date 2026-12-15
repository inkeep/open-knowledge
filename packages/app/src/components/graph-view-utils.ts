import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { LinkGraphNode, LinkGraphSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { t } from '@lingui/core/macro';
import type { DocumentIndex } from '@/editor/document-index';
import {
  hashFromDocPath,
  hashFromFolderPath,
  hashIfListed,
  pathOfPageToCreate,
} from '@/lib/doc-hash';

export type GraphDocLinkKind = 'document' | 'folder' | 'missing_document';

interface DocGraphNode {
  kind: 'doc';
  linkKind: GraphDocLinkKind;
  id: string;
  label: string;
  docName: string;
  path?: DocumentPath;
  anchor: string | null;
  cluster?: string | null;
  category?: string | null;
  tags?: string[] | null;
  managed?: boolean;
  bornAt?: number;
}

interface ExternalGraphNode {
  kind: 'external';
  id: string;
  label: string;
  url: string;
  bornAt?: number;
}

export type GraphNode = DocGraphNode | ExternalGraphNode;

export interface GraphLink {
  source: string;
  target: string;
  bornAt?: number;
}

export interface GraphData {
  nodes: GraphNode[];
  links: GraphLink[];
}

function graphNodeOf(node: LinkGraphNode): GraphNode | null {
  switch (node.kind) {
    case 'unknown':
      return null;
    case 'external':
      return { kind: 'external', id: node.key, label: node.title, url: node.url };
    case 'folder':
      return {
        kind: 'doc',
        linkKind: 'folder',
        id: node.key,
        label: node.path,
        docName: node.path,
        anchor: null,
      };
    case 'document':
      return {
        kind: 'doc',
        linkKind: 'document',
        id: node.key,
        label: node.title,
        docName: node.path,
        path: storedDocumentPath(node.path),
        anchor: node.anchor,
        cluster: node.cluster,
        category: node.category,
        tags: node.tags,
        managed: node.managed,
      };
    case 'missing_document':
      return {
        kind: 'doc',
        linkKind: 'missing_document',
        id: node.key,
        label: node.target,
        docName: node.target,
        anchor: null,
      };
  }
}

export function graphDataOf(answer: LinkGraphSuccess): GraphData & { readonly truncated: boolean } {
  const nodes = answer.nodes.flatMap((node) => graphNodeOf(node) ?? []);
  const drawn = new Set(nodes.map(({ id }) => id));
  return {
    nodes,
    links: answer.links
      .filter((link) => drawn.has(link.from) && drawn.has(link.to))
      .map((link) => ({ source: link.from, target: link.to })),
    truncated: answer.truncated,
  };
}

export type GraphDocDisplayState = 'doc' | 'folder' | 'missing';

export function serverDisplayIntent<
  Intent extends { displayState: GraphDocDisplayState; hashDocName: string; hash: string | null },
>(
  node: Pick<DocGraphNode, 'linkKind' | 'docName'>,
  listing: { readonly listed: boolean; readonly pages: ReadonlySet<string> },
  resolve: () => Intent,
): Intent | { displayState: GraphDocDisplayState; hashDocName: string; hash: null } {
  if (!listing.listed) return resolve();
  if (node.linkKind === 'folder')
    return { displayState: 'folder', hashDocName: node.docName, hash: null };
  if (
    node.linkKind === 'missing_document' &&
    resolveName(listing.pages, node.docName) === undefined
  )
    return { displayState: 'missing', hashDocName: node.docName, hash: null };
  return { ...resolve(), displayState: 'doc' };
}

type GraphNodePhysicsKey =
  | 'x'
  | 'y'
  | 'z'
  | 'vx'
  | 'vy'
  | 'vz'
  | 'fx'
  | 'fy'
  | 'fz'
  | 'index'
  | '__indexColor';

type MutableGraphNode = GraphNode & Partial<Record<GraphNodePhysicsKey, number | string | null>>;
type MutableGraphLink = GraphLink & {
  source: unknown;
  target: unknown;
  __indexColor?: string;
};

type GraphDocSelection = Pick<DocGraphNode, 'linkKind' | 'docName' | 'path' | 'label' | 'anchor'>;
export type GraphNodeSelection =
  | ({
      kind: 'doc';
    } & Pick<DocGraphNode, 'id' | 'linkKind' | 'docName' | 'path' | 'label' | 'anchor'>)
  | ({
      kind: 'external';
    } & Pick<ExternalGraphNode, 'id' | 'label' | 'url'>);

export type GraphDocClickBehavior = 'navigate' | 'select';
export type GraphNodeVisualState =
  | 'default'
  | 'active'
  | 'selected'
  | 'active-selected'
  | 'external-selected'
  | 'external';

const DEFAULT_GRAPH_NODE_RADIUS = 5;
const SELECTED_GRAPH_NODE_RADIUS = 7;
const ACTIVE_GRAPH_NODE_RADIUS = 8;
const GRAPH_NODE_PHYSICS_KEYS = [
  'x',
  'y',
  'z',
  'vx',
  'vy',
  'vz',
  'fx',
  'fy',
  'fz',
  'index',
  '__indexColor',
] as const satisfies readonly GraphNodePhysicsKey[];

type GraphNodeClickAction =
  | { kind: 'external'; url: string }
  | { kind: 'navigate'; docName: string; hash: string }
  | { kind: 'unresolved' }
  | { kind: 'select'; selection: GraphNodeSelection };

function copyGraphNodePhysics(nextNode: MutableGraphNode, prevNode: MutableGraphNode): void {
  for (const key of GRAPH_NODE_PHYSICS_KEYS) {
    const value = prevNode[key];
    if (value !== undefined) {
      nextNode[key] = value;
    }
  }
}

export function getGraphLinkEndpointId(endpoint: unknown): string {
  if (typeof endpoint === 'string') return endpoint;
  if (endpoint !== null && typeof endpoint === 'object' && 'id' in endpoint) {
    return String((endpoint as { id: unknown }).id);
  }
  return '';
}

export function buildGraphNodeSignature(nodes: GraphNode[]): string {
  return nodes.map((node) => `${node.id}:${node.label}`).join(',');
}

export function buildGraphLinkSignature(links: GraphLink[]): string {
  return links
    .map((link) => `${getGraphLinkEndpointId(link.source)}>${getGraphLinkEndpointId(link.target)}`)
    .join(',');
}

export function reconcileGraphData(
  previous: GraphData,
  next: GraphData,
  now: number = Date.now(),
): GraphData {
  const previousNodesById = new Map(
    (previous.nodes as MutableGraphNode[]).map((node) => [node.id, node] as const),
  );
  const nextNodes = next.nodes.map((node) => {
    const mergedNode = { ...node } as MutableGraphNode;
    const previousNode = previousNodesById.get(node.id);
    if (previousNode) {
      copyGraphNodePhysics(mergedNode, previousNode);
      mergedNode.bornAt = previousNode.bornAt ?? now;
    } else {
      mergedNode.bornAt = now;
    }
    return mergedNode as GraphNode;
  });

  const previousLinksByKey = new Map(
    (previous.links as MutableGraphLink[]).map((link) => [
      `${getGraphLinkEndpointId(link.source)}>${getGraphLinkEndpointId(link.target)}`,
      link,
    ]),
  );
  const nextLinks = next.links.map((link) => {
    const mergedLink = { ...link } as MutableGraphLink;
    const sourceId = getGraphLinkEndpointId(link.source);
    const targetId = getGraphLinkEndpointId(link.target);
    const previousLink = previousLinksByKey.get(`${sourceId}>${targetId}`);
    if (previousLink?.__indexColor) {
      mergedLink.__indexColor = previousLink.__indexColor;
    }
    if (previousLink?.bornAt !== undefined) {
      mergedLink.bornAt = previousLink.bornAt;
    } else {
      mergedLink.bornAt = now;
    }
    return mergedLink as GraphLink;
  });

  return {
    nodes: nextNodes,
    links: nextLinks,
  };
}

export function getGraphNodeTooltipLabel(
  node: GraphNode,
  options: {
    displayState?: GraphDocDisplayState;
  } = {},
): string {
  if (node.kind === 'external') return escapeHtml(node.url);

  const title = node.label ?? node.id;
  const displayState = options.displayState ?? 'doc';
  const hasMetadata = node.cluster || node.category || (node.tags && node.tags.length > 0);
  if (displayState === 'doc' && !hasMetadata) return escapeHtml(title);

  const lines: string[] = [
    ...getGraphNodeTooltipStatusLines(displayState),
    `<div style="font-weight:600;font-size:14px;margin-bottom:${hasMetadata ? 8 : 0}px;padding-bottom:${hasMetadata ? 6 : 0}px;border-bottom:${hasMetadata ? '1px solid var(--border)' : 'none'}">${escapeHtml(title)}</div>`,
  ];

  if (node.cluster) {
    lines.push(
      `<div style="font-size:12.5px;margin-bottom:2px"><span style="font-weight:600">cluster:</span> ${escapeHtml(node.cluster)}</div>`,
    );
  }
  if (node.category) {
    lines.push(
      `<div style="font-size:12.5px;margin-bottom:2px"><span style="font-weight:600">category:</span> ${escapeHtml(node.category)}</div>`,
    );
  }
  if (node.tags && node.tags.length > 0) {
    lines.push(
      `<div style="font-size:12.5px"><span style="font-weight:600">tags:</span> ${node.tags.map(escapeHtml).join(', ')}</div>`,
    );
  }

  return lines.join('');
}

function getGraphNodeTooltipStatusLines(displayState: GraphDocDisplayState): string[] {
  if (displayState === 'missing') {
    return [
      `<div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:var(--destructive);margin-bottom:6px">${escapeHtml(t`Broken link`)}</div>`,
      `<div style="font-size:12px;margin-bottom:8px">${escapeHtml(t`Create this page, then open it in the editor.`)}</div>`,
    ];
  }
  if (displayState === 'folder') {
    return [
      `<div style="font-size:11px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;margin-bottom:6px">${escapeHtml(t`Folder`)}</div>`,
      `<div style="font-size:12px;margin-bottom:8px">${escapeHtml(t`Open folder overview`)}</div>`,
    ];
  }
  return [];
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function getGraphNodeVisualState(
  node: GraphNode,
  {
    activeDocName,
    selectedNodeId,
  }: {
    activeDocName: string;
    selectedNodeId: string | null;
  },
): GraphNodeVisualState {
  const isSelected = selectedNodeId !== null && node.id === selectedNodeId;

  if (node.kind === 'external') {
    return isSelected ? 'external-selected' : 'external';
  }

  const isActive = node.docName === activeDocName;

  if (isActive && isSelected) {
    return 'active-selected';
  }
  if (isActive) {
    return 'active';
  }
  if (isSelected) {
    return 'selected';
  }
  return 'default';
}

export function getGraphNodeCanvasRadius(state: GraphNodeVisualState): number {
  if (state === 'active' || state === 'active-selected') {
    return ACTIVE_GRAPH_NODE_RADIUS;
  }
  if (state === 'selected' || state === 'external-selected') {
    return SELECTED_GRAPH_NODE_RADIUS;
  }
  return DEFAULT_GRAPH_NODE_RADIUS;
}

export function getGraphNodePointerRadius(
  state: GraphNodeVisualState,
  globalScale: number,
): number {
  const baseRadius = getGraphNodeCanvasRadius(state);
  if (
    state === 'active' ||
    state === 'selected' ||
    state === 'active-selected' ||
    state === 'external-selected'
  ) {
    return baseRadius + 2 / Math.max(globalScale, 0.01);
  }
  return baseRadius;
}

function graphDocHash(
  documentIndex: DocumentIndex,
  target: Pick<DocGraphNode, 'linkKind' | 'docName' | 'path' | 'anchor'>,
): string | null {
  const { linkKind, docName, path, anchor } = target;
  if (linkKind === 'folder') return hashFromFolderPath(docName, anchor);
  if (path !== undefined) return hashFromDocPath(path, anchor);
  const listed = hashIfListed(documentIndex, docName, anchor);
  if (listed !== null || linkKind !== 'missing_document') return listed;
  const pageToCreate = pathOfPageToCreate(docName);
  return pageToCreate === null ? null : hashFromDocPath(pageToCreate, anchor);
}

export function getHashForGraphDocSelection(
  documentIndex: DocumentIndex,
  selection: GraphDocSelection,
): string | null {
  return graphDocHash(documentIndex, selection);
}

export function resolveGraphNodeClickAction(
  node: GraphNode,
  docClickBehavior: GraphDocClickBehavior,
  documentIndex: DocumentIndex,
  navigationIntent?: { hashDocName: string; hash: string | null },
): GraphNodeClickAction {
  if (node.kind === 'external') {
    if (docClickBehavior === 'select') {
      return {
        kind: 'select',
        selection: {
          kind: 'external',
          id: node.id,
          label: node.label,
          url: node.url,
        },
      };
    }
    return { kind: 'external', url: node.url };
  }

  if (docClickBehavior === 'select') {
    return {
      kind: 'select',
      selection: {
        kind: 'doc',
        id: node.id,
        linkKind: node.linkKind,
        docName: node.docName,
        ...(node.path === undefined ? {} : { path: node.path }),
        label: node.label,
        anchor: node.anchor ?? null,
      },
    };
  }

  if (node.path !== undefined) {
    const hash = graphDocHash(documentIndex, node);
    return hash === null
      ? { kind: 'unresolved' }
      : { kind: 'navigate', docName: node.docName, hash };
  }
  const docName = navigationIntent?.hashDocName ?? node.docName;
  const hash =
    navigationIntent?.hash ??
    graphDocHash(
      documentIndex,
      docName === node.docName ? node : { linkKind: node.linkKind, docName, anchor: node.anchor },
    );
  return hash === null ? { kind: 'unresolved' } : { kind: 'navigate', docName, hash };
}

export function haveSameGraphObjects(left: GraphData, right: GraphData): boolean {
  return (
    left.nodes.length === right.nodes.length &&
    left.links.length === right.links.length &&
    left.nodes.every((node, index) => node === right.nodes[index]) &&
    left.links.every((link, index) => link === right.links[index])
  );
}
