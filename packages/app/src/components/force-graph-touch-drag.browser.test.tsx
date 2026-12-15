import { cleanup, render, waitFor } from '@testing-library/react';
import { createRef } from 'react';
import ForceGraph2D, {
  type ForceGraphMethods,
  type LinkObject,
  type NodeObject,
} from 'react-force-graph-2d';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { cdp } from 'vitest/browser';

type GraphNode = NodeObject<{ id: string }>;
type GraphMethods = ForceGraphMethods<GraphNode, LinkObject<GraphNode>>;

interface ScreenPoint {
  x: number;
  y: number;
}

const uncaught: unknown[] = [];

function recordUncaught(event: ErrorEvent): void {
  uncaught.push(event.error ?? event.message);
}

beforeEach(async () => {
  uncaught.length = 0;
  window.addEventListener('error', recordUncaught);
  onTestFinished(async () => {
    await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: false });
  });
  await cdp().send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 2 });
  expect(navigator.maxTouchPoints).toBe(2);
});

afterEach(() => {
  window.removeEventListener('error', recordUncaught);
  cleanup();
});

async function renderGraph() {
  const node: GraphNode = { id: 'notes' };
  const graphRef = createRef<GraphMethods>();
  const hovered: Array<GraphNode | null> = [];
  const view = render(
    <ForceGraph2D<GraphNode, LinkObject<GraphNode>>
      ref={graphRef}
      width={320}
      height={320}
      graphData={{ nodes: [node], links: [] }}
      cooldownTicks={0}
      nodeRelSize={12}
      onNodeHover={(hoveredNode) => {
        hovered.push(hoveredNode);
      }}
    />,
  );
  const canvas = await waitFor(() => {
    const found = view.container.querySelector('canvas');
    if (found === null) throw new Error('the graph rendered no canvas');
    return found;
  });
  const nodePoint = (): ScreenPoint => {
    const graph = graphRef.current;
    if (graph === null || node.x === undefined || node.y === undefined) {
      throw new Error('the graph has not laid out its node yet');
    }
    const local = graph.graph2ScreenCoords(node.x, node.y);
    const box = canvas.getBoundingClientRect();
    return { x: box.left + local.x, y: box.top + local.y };
  };
  await waitFor(() => {
    const point = nodePoint();
    canvas.dispatchEvent(
      new PointerEvent('pointermove', {
        bubbles: true,
        pointerType: 'mouse',
        clientX: point.x,
        clientY: point.y,
      }),
    );
    expect(hovered.at(-1)).toBe(node);
  });
  return { canvas, node, nodePoint };
}

function touchAt(canvas: HTMLCanvasElement, identifier: number, point: ScreenPoint): Touch {
  return new Touch({
    identifier,
    target: canvas,
    clientX: point.x,
    clientY: point.y,
    pageX: point.x + window.scrollX,
    pageY: point.y + window.scrollY,
  });
}

function pressDown(canvas: HTMLCanvasElement, landing: Touch[], held: Touch[]): void {
  for (const touch of landing) {
    canvas.dispatchEvent(
      new PointerEvent('pointerdown', {
        bubbles: true,
        pointerId: touch.identifier + 1,
        pointerType: 'touch',
        isPrimary: touch.identifier === 0,
        clientX: touch.clientX,
        clientY: touch.clientY,
      }),
    );
  }
  canvas.dispatchEvent(
    new TouchEvent('touchstart', {
      bubbles: true,
      cancelable: true,
      changedTouches: landing,
      targetTouches: held,
      touches: held,
    }),
  );
}

function move(canvas: HTMLCanvasElement, moved: Touch, held: Touch[]): void {
  canvas.dispatchEvent(
    new TouchEvent('touchmove', {
      bubbles: true,
      cancelable: true,
      changedTouches: [moved],
      targetTouches: held,
      touches: held,
    }),
  );
}

function liftAll(canvas: HTMLCanvasElement, lifting: Touch[]): void {
  canvas.dispatchEvent(
    new TouchEvent('touchend', {
      bubbles: true,
      cancelable: true,
      changedTouches: lifting,
      targetTouches: [],
      touches: [],
    }),
  );
}

test.each([{ landing: 'together' }, { landing: 'one after the other' }] as const)(
  'two fingers landing $landing on one node let the first finger drag it and release it unpinned without an uncaught error',
  async ({ landing }) => {
    const { canvas, node, nodePoint } = await renderGraph();
    const point = nodePoint();
    const first = touchAt(canvas, 0, point);
    const second = touchAt(canvas, 1, { x: point.x + 2, y: point.y + 2 });

    if (landing === 'together') {
      pressDown(canvas, [first, second], [first, second]);
    } else {
      pressDown(canvas, [first], [first]);
      pressDown(canvas, [second], [first, second]);
    }
    const startX = node.x ?? Number.POSITIVE_INFINITY;
    const movedFirst = touchAt(canvas, 0, { x: point.x + 60, y: point.y });
    move(canvas, movedFirst, [movedFirst, second]);
    expect(node.x).toBeGreaterThan(startX);

    liftAll(canvas, [movedFirst, second]);

    expect(uncaught).toEqual([]);
    expect(node.fx).toBeUndefined();
    expect(node.fy).toBeUndefined();
    expect(canvas.classList.contains('grabbable')).toBe(false);
  },
);

test('one finger still drags a node and releases it unpinned', async () => {
  const { canvas, node, nodePoint } = await renderGraph();
  const start = nodePoint();
  const startX = node.x;
  const finger = touchAt(canvas, 0, start);
  pressDown(canvas, [finger], [finger]);

  const moved = touchAt(canvas, 0, { x: start.x + 60, y: start.y });
  move(canvas, moved, [moved]);
  expect(node.fx).toBeDefined();
  expect(node.x).toBeGreaterThan(startX ?? Number.POSITIVE_INFINITY);

  liftAll(canvas, [moved]);

  expect(uncaught).toEqual([]);
  expect(node.fx).toBeUndefined();
  expect(canvas.classList.contains('grabbable')).toBe(false);
});
