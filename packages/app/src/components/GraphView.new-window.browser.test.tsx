import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { type Ref, useImperativeHandle } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { fallbackGraphPalette } from '@/components/graph-theme';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/button';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let shownNodes = 0;
const centered: { x: number; y: number }[] = [];
const layout: { settle?: () => void; nodes?: { id: string; x: number; y: number }[] } = {};
const startPositions = new Map<string, { x: number; y: number }>();

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/components/PageListContext', () => ({
  usePageList: () => pageListDouble({ pages: new Set(['notes.md']) }),
}));
vi.mock('react-force-graph-2d', () => ({
  default: function FakeForceGraph2D({
    ref,
    graphData,
    onEngineStop,
  }: {
    ref?: Ref<unknown>;
    graphData: { nodes: unknown[] };
    onEngineStop: () => void;
  }) {
    shownNodes = graphData.nodes.length;
    layout.settle = onEngineStop;
    layout.nodes = graphData.nodes as { id: string; x: number; y: number }[];
    for (const node of layout.nodes)
      if (node.x === undefined) Object.assign(node, startPositions.get(node.id));
    useImperativeHandle(ref, () => ({
      centerAt: (x: number, y: number) => centered.push({ x, y }),
      zoom: (level?: number) => (level === undefined ? 1 : undefined),
      graph2ScreenCoords: (x: number, y: number) => ({ x, y }),
    }));
    return null;
  },
}));

expectPageListDoublesToConform('usePageList');

const { GraphView } = await import('./GraphView');
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');

const GUIDE = 'https://example.com/guide';
const GUIDE_AT = { x: 200, y: 120 };
const NOTES_AT = { x: 40, y: 60 };
const PLANS_AT = { x: 120, y: 220 };
const LOCAL_SERVER = 'http://127.0.0.1:5200';
const ATTACHMENT = `${LOCAL_SERVER}/plan.pdf`;
const ATTACHMENT_AT = { x: 300, y: 60 };
startPositions.set('notes', NOTES_AT);
startPositions.set(GUIDE, GUIDE_AT);
startPositions.set(ATTACHMENT, ATTACHMENT_AT);
startPositions.set('plans', PLANS_AT);

function documentNode(key: string, title: string, id: string) {
  return {
    key,
    kind: 'document',
    target: `${key}.md`,
    id,
    path: `${key}.md`,
    title,
    anchor: null,
    cluster: null,
    category: null,
    tags: [],
    managed: false,
  };
}

const openExternal = vi.fn(async () => undefined);
const openAsset = vi.fn(async () => ({ ok: true as const }));

beforeEach(() => {
  shownNodes = 0;
  centered.length = 0;
  openExternal.mockClear();
  openAsset.mockClear();
  window.location.hash = '#/notes.md';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      brainApiRoute(input) === 'links/graph'
        ? Response.json({
            nodes: [
              documentNode('notes', 'Notes', '00000000-0000-4000-8000-0000000000c1'),
              { key: GUIDE, kind: 'external', url: GUIDE, title: 'Guide' },
              { key: ATTACHMENT, kind: 'external', url: ATTACHMENT, title: 'plan.pdf' },
              documentNode('plans', 'Plans', '00000000-0000-4000-8000-0000000000c2'),
            ],
            links: [
              { from: 'notes', to: GUIDE },
              { from: 'notes', to: 'plans' },
              { from: 'notes', to: ATTACHMENT },
            ],
            truncated: false,
          })
        : new Response(null, { status: 404 }),
    ),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

async function showGraph(): Promise<HTMLElement> {
  const view = renderWithI18n(
    <GraphView activeDocName="notes.md" palette={fallbackGraphPalette('light')} />,
  );
  await waitFor(() => expect(shownNodes).toBe(4));
  vi.stubGlobal('okDesktop', { shell: { openExternal, openAsset } });
  const graph = view.container.querySelector<HTMLElement>('[data-graph-view]');
  if (graph === null) throw new Error('the graph view is not shown');
  return graph;
}

function tap(
  graph: HTMLElement,
  at: { x: number; y: number },
  gesture: { button: number; metaKey?: boolean },
): void {
  const box = graph.getBoundingClientRect();
  for (const type of ['pointerdown', 'pointerup'] as const)
    graph.dispatchEvent(
      new PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        clientX: box.left + at.x,
        clientY: box.top + at.y,
        ...gesture,
      }),
    );
}

test.each([
  { gesture: { button: 1 }, name: 'a middle click' },
  { gesture: { button: 0, metaKey: true }, name: 'a Command click' },
])('$name on a web node of the graph opens its page in a new window', async ({ gesture }) => {
  const graph = await showGraph();

  tap(graph, GUIDE_AT, gesture);

  expect(openExternal.mock.calls).toEqual([[GUIDE, { newWindow: true }]]);
});

test('a plain click on a web node of the graph opens its page without asking for a new window', async () => {
  const graph = await showGraph();

  tap(graph, GUIDE_AT, { button: 0 });

  expect(openExternal.mock.calls).toEqual([[GUIDE]]);
});

test.each([
  { gesture: { button: 0 }, name: 'a plain click' },
  { gesture: { button: 1 }, name: 'a middle click' },
])(
  '$name on a file of the local brain in the graph opens it in its default app',
  async ({ gesture }) => {
    enterBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: LOCAL_SERVER,
    });
    const graph = await showGraph();

    tap(graph, ATTACHMENT_AT, gesture);

    expect(openAsset.mock.calls).toEqual([
      ['plan.pdf', { revealIfRefused: true, server: LOCAL_SERVER }],
    ]);
    expect(openExternal).not.toHaveBeenCalled();
  },
);

function useDesktopBridge(): void {
  vi.stubGlobal('okDesktop', { shell: { openExternal, openAsset } });
}

async function focusShownGraph(): Promise<void> {
  renderWithI18n(
    <>
      <Button>Before the graph</Button>
      <GraphView activeDocName="notes.md" palette={fallbackGraphPalette('light')} />
    </>,
  );
  await waitFor(() => expect(shownNodes).toBe(4));
  const canvas = screen.getByRole('listbox', { name: 'Graph visualization of document links' });
  screen.getByRole('button', { name: 'Before the graph' }).focus();
  await userEvent.tab();
  await waitFor(() => expect(document.activeElement).toBe(canvas));
}

const chosen = () => screen.getByRole('option', { selected: true });

test('the item that Tab chose stays in view where the layout moves it, and a graph with no keyboard choice settles on the open page', async () => {
  await focusShownGraph();
  expect(chosen().textContent).toBe('Guide');
  const guide = layout.nodes?.find(({ id }) => id === GUIDE) ?? expect.unreachable('Guide shows');
  guide.x = 260;
  guide.y = 30;

  act(() => layout.settle?.());
  expect(centered.at(-1)).toEqual({ x: 260, y: 30 });

  await userEvent.keyboard('{Escape}');
  act(() => layout.settle?.());
  expect(centered.at(-1)).toEqual(NOTES_AT);
});

test('the layout settles on the open page while focus is outside the graph, and Tab back brings the kept choice into view again', async () => {
  await focusShownGraph();
  await userEvent.keyboard('{ArrowRight}{ArrowRight}');
  expect(chosen().textContent).toBe('plan.pdf');

  await userEvent.tab({ shift: true });
  act(() => layout.settle?.());
  expect(centered.at(-1)).toEqual(NOTES_AT);

  await userEvent.tab();
  expect(chosen().textContent).toBe('plan.pdf');
  expect(centered.at(-1)).toEqual(ATTACHMENT_AT);
  act(() => layout.settle?.());
  expect(centered.at(-1)).toEqual(ATTACHMENT_AT);
});

test('Enter on a web node chosen from the keyboard opens its page, and Command with Enter opens it in a new window', async () => {
  await focusShownGraph();
  useDesktopBridge();

  await userEvent.keyboard('{Enter}');
  expect(openExternal.mock.calls).toEqual([[GUIDE]]);

  await userEvent.keyboard('{Meta>}{Enter}{/Meta}');
  expect(openExternal.mock.calls).toEqual([[GUIDE], [GUIDE, { newWindow: true }]]);
});

test('a file of the shown brain chosen from the keyboard says where it opens', async () => {
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: LOCAL_SERVER,
  });
  await focusShownGraph();
  expect(chosen()).not.toHaveAccessibleDescription();

  await userEvent.keyboard('{ArrowRight}{ArrowRight}');

  expect(chosen().textContent).toBe('plan.pdf');
  expect(chosen()).toHaveAccessibleDescription(
    'Open this file in its default app, or show it in its folder.',
  );
});
