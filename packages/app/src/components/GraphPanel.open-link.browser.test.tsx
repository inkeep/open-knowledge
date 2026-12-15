import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import type { GraphNodeSelection } from '@/components/graph-view-utils';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const graph: { select?: (node: GraphNodeSelection) => void } = {};

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actualPageListContext =
    await importOriginal<typeof import('@/components/PageListContext')>();
  return {
    ...actualPageListContext,
    usePageList: () => pageListDouble({ pages: new Set(['docs/Active']) }),
  };
});

expectPageListDoublesToConform('usePageList');
vi.doMock('@/components/GraphView', async (importOriginal) => {
  const actualGraphView = await importOriginal<typeof import('@/components/GraphView')>();
  return {
    ...actualGraphView,
    GraphView: ({
      isExpanded,
      onSelectNode,
    }: {
      isExpanded: boolean;
      onSelectNode: typeof graph.select;
    }) => {
      graph.select = onSelectNode;
      return <div data-testid="graph-view" data-expanded={String(isExpanded)} />;
    },
  };
});

const GUIDE = 'https://example.com/guide';
const LOCAL_SERVER = 'http://127.0.0.1:5200';
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');

afterEach(() => {
  cleanup();
  graph.select = undefined;
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

async function chooseInExpandedGraph(selection: GraphNodeSelection): Promise<void> {
  const { GraphPanel } = await import('@/components/GraphPanel');
  window.location.hash = '#/docs/Active';
  render(
    <TooltipProvider>
      <BaseToaster />
      <GraphPanel activeDocName="docs/Active" />
    </TooltipProvider>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Expand graph' }));
  act(() => graph.select?.(selection));
}

test('Open link on a web node chosen in the expanded graph opens it in a new window from the keyboard, keeps the graph expanded and keeps focus on Open link', async () => {
  await chooseInExpandedGraph({ kind: 'external', id: GUIDE, label: 'Guide', url: GUIDE });
  const openExternal = vi.fn(async () => undefined);
  vi.stubGlobal('okDesktop', { shell: { openExternal } });
  const open = screen.getByRole('button', { name: 'Open link' });

  open.focus();
  await userEvent.keyboard('{Enter}');

  expect(openExternal.mock.calls).toEqual([[GUIDE, { newWindow: true }]]);
  expect(screen.getByRole('group', { name: 'Expanded graph mode' })).toBeTruthy();
  expect(screen.getByTestId('graph-view').dataset.expanded).toBe('true');
  expect(document.activeElement).toBe(open);
});

test('a file of the local brain chosen in the graph says that it opens in its default app or shows it in its folder, and says so when it cannot open', async () => {
  enterBrain({
    brain: {
      host: 'device',
      brainId:
        parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
        expect.unreachable('the brain id parses'),
    },
    server: LOCAL_SERVER,
  });
  const attachment = `${LOCAL_SERVER}/plan.pdf`;
  await chooseInExpandedGraph({
    kind: 'external',
    id: attachment,
    label: 'plan.pdf',
    url: attachment,
  });
  const openExternal = vi.fn(async () => undefined);
  const openAsset = vi.fn(async () => ({ ok: false as const, reason: 'not-found' }));
  vi.stubGlobal('okDesktop', { shell: { openExternal, openAsset } });

  expect(
    screen.getByText('Open this file in its default app, or show it in its folder.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Open link' })).toHaveAccessibleDescription(
    'Open this file in its default app, or show it in its folder.',
  );
  await userEvent.click(screen.getByRole('button', { name: 'Open link' }));

  expect(openAsset.mock.calls).toEqual([
    ['plan.pdf', { revealIfRefused: true, server: LOCAL_SERVER }],
  ]);
  expect(openExternal).not.toHaveBeenCalled();
  expect(await screen.findByText("Couldn't open this file from your computer.")).toBeTruthy();
});
