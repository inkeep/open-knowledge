import { waitFor } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { Button } from '@/components/ui/base-button';
import { TooltipProvider } from '@/components/ui/tooltip';
import { ParkingActivity } from '@/lib/activity-park';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { MermaidLightbox } from './Mermaid';

vi.mock('@/lib/mermaid-renderer', () => ({
  loadMermaid: async () => ({
    initialize: () => {},
    parse: () => Promise.resolve({}),
    render: async () => ({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="200" height="100" /></svg>',
    }),
  }),
}));

const onOpenChange = vi.fn();

function Documents({ shown, open }: { shown: 'diagram' | 'equations'; open: boolean }) {
  return (
    <TooltipProvider>
      <ParkingActivity visible={shown === 'diagram'}>
        <div>
          <MermaidLightbox chart={'graph TD\n  A --> B'} open={open} onOpenChange={onOpenChange} />
        </div>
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

test('a diagram closed just before its document is left does not cover the next document, and finishes closing when its document returns', async () => {
  const view = renderWithI18n(<Documents shown="diagram" open />);
  const expanded = page.getByRole('dialog', { name: 'Mermaid diagram' });
  await expect.element(expanded).toBeVisible();
  const expandedDiagram = expanded.element();

  view.rerender(<Documents shown="diagram" open={false} />);
  expect(expandedDiagram.getAnimations()).not.toHaveLength(0);
  view.rerender(<Documents shown="equations" open={false} />);
  await waitFor(() => expect(document.getAnimations()).toHaveLength(0));

  const destination = page.getByRole('button', { name: 'Equation properties' }).element();
  expect(expandedDiagram.checkVisibility()).toBe(false);
  expect(document.elementFromPoint(...centerOf(destination))).toBe(destination);

  view.rerender(<Documents shown="diagram" open={false} />);
  await waitFor(() => expect(expandedDiagram.isConnected).toBe(false));
});
