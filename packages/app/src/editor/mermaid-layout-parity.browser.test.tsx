import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { TooltipProvider } from '@/components/ui/tooltip';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MermaidView } from './components/Mermaid';
import { fence, renderDiagramPage } from './mermaid-page.test-helper';

test('a cold inline sequence diagram keeps the dimensions of the ordinary viewer', async ({
  onTestFinished,
}) => {
  const chart = 'sequenceDiagram\nGuide->>Reader: Tide signal';
  const style = getComputedStyle(document.body);
  const faces = await document.fonts.load(`${style.fontSize} ${style.fontFamily}`, chart);
  expect(faces.length).toBeGreaterThan(0);
  const viewer = renderWithI18n(
    <TooltipProvider>
      <section aria-label="Ordinary viewer">
        <MermaidView chart={chart} />
      </section>
    </TooltipProvider>,
  );
  onTestFinished(() => viewer.unmount());
  const drawing = (name: string) =>
    page.getByRole('region', { name }).getByText('Tide signal', { exact: true });
  const ordinary = drawing('Ordinary viewer');
  await expect.element(ordinary).toBeVisible();
  await document.fonts.ready;
  const expected = ordinary.element().closest('svg')?.getAttribute('viewBox');
  expect(expected).toBeTruthy();
  await renderDiagramPage(fence(chart));
  const inline = drawing('Survey page');
  await expect.element(inline).toBeVisible();
  expect(inline.element().closest('svg')?.getAttribute('viewBox')).toBe(expected);
});
