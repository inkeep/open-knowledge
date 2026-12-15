import { waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { ExcalidrawEmbed } from './ExcalidrawEmbed';

const board = vi.hoisted(() => ({
  status: { kind: 'ready', text: JSON.stringify({ elements: [{ id: 'a' }] }) } as const,
}));

vi.mock('@excalidraw/excalidraw', () => ({
  exportToSvg: async () => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '640');
    svg.setAttribute('height', '480');
    return svg;
  },
  restoreElements: (elements: unknown) => elements ?? [],
  restoreAppState: () => ({}),
}));

vi.mock(import('./live-doc-pool.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveDoc: () => ({ status: board.status, awareness: null }),
}));

function Documents({ shown, expandOpen }: { shown: 'board' | 'equations'; expandOpen: boolean }) {
  return (
    <TooltipProvider>
      <ParkingActivity visible={shown === 'board'}>
        <ExcalidrawEmbed src="/tests/board.excalidraw" title="Flow board" expandOpen={expandOpen} />
      </ParkingActivity>
      <ParkingActivity visible={shown === 'equations'}>
        <div className="fixed inset-0 grid place-items-center">
          <Button>Equation properties</Button>
        </div>
      </ParkingActivity>
    </TooltipProvider>
  );
}

function centerOf(element: Element): [number, number] {
  const rect = element.getBoundingClientRect();
  return [rect.left + rect.width / 2, rect.top + rect.height / 2];
}

test('a board closed just before its document is left does not cover the next document, and finishes closing when its document returns', async () => {
  const view = renderWithI18n(<Documents shown="board" expandOpen />);
  const expanded = page.getByRole('dialog', { name: 'Flow board' });
  await expect.element(expanded.getByRole('img')).toBeVisible();
  const expandedBoard = expanded.element();

  view.rerender(<Documents shown="board" expandOpen={false} />);
  expect(expandedBoard.getAnimations()).not.toHaveLength(0);
  view.rerender(<Documents shown="equations" expandOpen={false} />);
  await waitFor(() => expect(document.getAnimations()).toHaveLength(0));

  const destination = page.getByRole('button', { name: 'Equation properties' }).element();
  expect(expandedBoard.checkVisibility()).toBe(false);
  expect(document.elementFromPoint(...centerOf(destination))).toBe(destination);

  view.rerender(<Documents shown="board" expandOpen={false} />);
  await waitFor(() => expect(expandedBoard.isConnected).toBe(false));
});

test('a board left open when its document is left stays out of the next document, and is still open when its document returns', async () => {
  const view = renderWithI18n(<Documents shown="board" expandOpen />);
  const expanded = page.getByRole('dialog', { name: 'Flow board' });
  await expect.element(expanded.getByRole('img')).toBeVisible();
  const expandedBoard = expanded.element();

  view.rerender(<Documents shown="equations" expandOpen />);

  const destination = page.getByRole('button', { name: 'Equation properties' }).element();
  expect(expandedBoard.checkVisibility()).toBe(false);
  expect(document.elementFromPoint(...centerOf(destination))).toBe(destination);

  view.rerender(<Documents shown="board" expandOpen />);
  await expect.element(expanded).toBeVisible();
  expect(expanded.element()).toBe(expandedBoard);
});
