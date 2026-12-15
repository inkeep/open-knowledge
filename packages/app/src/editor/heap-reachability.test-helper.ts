import { cdp } from 'vitest/browser';

const REACT_DEVELOPMENT_BUILD_FIELDS = new Set([
  '_debugHookTypes',
  '_debugInfo',
  '_debugNeedsRemount',
  '_debugOwner',
  '_debugRootType',
  '_debugStack',
  '_debugTask',
  '_owner',
  '_store',
]);

const STRING_NODE_TYPES = new Set(['string', 'concatenated string', 'sliced string']);

type HeapSnapshot = {
  snapshot: {
    meta: {
      node_fields: string[];
      node_types: [string[], ...unknown[]];
      edge_fields: string[];
      edge_types: [string[], ...unknown[]];
    };
  };
  nodes: number[];
  edges: number[];
  strings: string[];
};

export type Retention = 'released' | 'reachable' | 'held only by React development fields';

async function takeHeapSnapshot(): Promise<HeapSnapshot> {
  const session = cdp();
  const chunks: string[] = [];
  const collect = (payload: { chunk: string }) => {
    chunks.push(payload.chunk);
  };
  session.on('HeapProfiler.addHeapSnapshotChunk', collect);
  try {
    await session.send('HeapProfiler.enable');
    await session.send('HeapProfiler.takeHeapSnapshot', { reportProgress: false });
  } finally {
    session.off('HeapProfiler.addHeapSnapshotChunk', collect);
  }
  return JSON.parse(chunks.join(''));
}

function fieldIndex(fields: readonly string[], name: string): number {
  const index = fields.indexOf(name);
  if (index < 0) throw new Error(`the heap snapshot has no ${name} field`);
  return index;
}

function analyse(heap: HeapSnapshot) {
  const { meta } = heap.snapshot;
  const nodeWidth = meta.node_fields.length;
  const edgeWidth = meta.edge_fields.length;
  const nodeType = fieldIndex(meta.node_fields, 'type');
  const nodeName = fieldIndex(meta.node_fields, 'name');
  const nodeEdgeCount = fieldIndex(meta.node_fields, 'edge_count');
  const edgeType = fieldIndex(meta.edge_fields, 'type');
  const edgeName = fieldIndex(meta.edge_fields, 'name_or_index');
  const edgeTarget = fieldIndex(meta.edge_fields, 'to_node');
  const nodeTypes = meta.node_types[0];
  const edgeTypes = meta.edge_types[0];
  const weak = fieldIndex(edgeTypes, 'weak');
  const shortcut = fieldIndex(edgeTypes, 'shortcut');
  const property = fieldIndex(edgeTypes, 'property');
  const nodeCount = heap.nodes.length / nodeWidth;
  const firstEdge = new Uint32Array(nodeCount + 1);
  for (let node = 0; node < nodeCount; node++) {
    firstEdge[node + 1] =
      firstEdge[node] + heap.nodes[node * nodeWidth + nodeEdgeCount] * edgeWidth;
  }
  const developmentFieldNames = new Set<number>();
  heap.strings.forEach((value, index) => {
    if (REACT_DEVELOPMENT_BUILD_FIELDS.has(value)) developmentFieldNames.add(index);
  });

  const reachableFromRoots = (ignoreDevelopmentFields: boolean): Uint8Array => {
    const seen = new Uint8Array(nodeCount);
    const queue = new Uint32Array(nodeCount);
    let head = 0;
    let tail = 0;
    seen[0] = 1;
    queue[tail++] = 0;
    while (head < tail) {
      const node = queue[head++];
      for (let edge = firstEdge[node]; edge < firstEdge[node + 1]; edge += edgeWidth) {
        const type = heap.edges[edge + edgeType];
        if (type === weak || (type === shortcut && node !== 0)) continue;
        if (
          ignoreDevelopmentFields &&
          type === property &&
          developmentFieldNames.has(heap.edges[edge + edgeName])
        ) {
          continue;
        }
        const target = heap.edges[edge + edgeTarget] / nodeWidth;
        if (seen[target] === 0) {
          seen[target] = 1;
          queue[tail++] = target;
        }
      }
    }
    return seen;
  };

  const documentsByGuid = (guids: ReadonlySet<string>): Map<string, number[]> => {
    const guidStrings = new Map<number, string>();
    for (let node = 0; node < nodeCount; node++) {
      const value = heap.strings[heap.nodes[node * nodeWidth + nodeName]];
      if (
        STRING_NODE_TYPES.has(nodeTypes[heap.nodes[node * nodeWidth + nodeType]]) &&
        guids.has(value)
      ) {
        guidStrings.set(node, value);
      }
    }
    const owners = new Map<string, number[]>();
    for (let node = 0; node < nodeCount; node++) {
      for (let edge = firstEdge[node]; edge < firstEdge[node + 1]; edge += edgeWidth) {
        if (heap.edges[edge + edgeType] !== property) continue;
        if (heap.strings[heap.edges[edge + edgeName]] !== 'guid') continue;
        const guid = guidStrings.get(heap.edges[edge + edgeTarget] / nodeWidth);
        if (guid !== undefined) owners.set(guid, [...(owners.get(guid) ?? []), node]);
      }
    }
    return owners;
  };

  return { reachableFromRoots, documentsByGuid };
}

export async function retentionUnderProductionReact(
  documentGuids: ReadonlyMap<string, string>,
): Promise<Map<string, Retention>> {
  const heap = analyse(await takeHeapSnapshot());
  const owners = heap.documentsByGuid(new Set(documentGuids.values()));
  const anyPath = heap.reachableFromRoots(false);
  const productionPath = heap.reachableFromRoots(true);
  const retention = new Map<string, Retention>();
  for (const [label, guid] of documentGuids) {
    const nodes = owners.get(guid) ?? [];
    if (nodes.length > 1) throw new Error(`${label} matches ${nodes.length} documents in the heap`);
    const [node] = nodes;
    if (node === undefined) {
      retention.set(label, 'released');
    } else if (anyPath[node] === 0) {
      throw new Error(`the heap holds ${label} but no path from the roots reaches it`);
    } else {
      retention.set(
        label,
        productionPath[node] === 1 ? 'reachable' : 'held only by React development fields',
      );
    }
  }
  return retention;
}
