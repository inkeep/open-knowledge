import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { FILE_VIEWER_REGION_SELECTOR } from './file-viewer-region';
import { MermaidFileViewer } from './MermaidFileViewer';
import { TooltipProvider } from './ui/tooltip';

test('in source mode the Mermaid viewer is one named region, with no second region nested inside', async ({
  onTestFinished,
}) => {
  const view = renderWithI18n(
    <TooltipProvider>
      <MermaidFileViewer
        fileName="flow.mmd"
        extension="mmd"
        loadText={async () => ({ ok: true, text: 'flowchart TD\n  A --> B\n' })}
      />
    </TooltipProvider>,
  );
  onTestFinished(() => view.unmount());
  await page.getByRole('radio', { name: 'Show source' }).click();
  await expect.element(page.getByText('A --> B', { exact: false })).toBeVisible();
  const regions = view.container.querySelectorAll(FILE_VIEWER_REGION_SELECTOR);
  expect(regions).toHaveLength(1);
  expect(page.getByRole('region', { name: 'flow.mmd' }).element()).toBe(regions[0]);
  expect(regions[0]?.hasAttribute('data-mermaid-file-viewer')).toBe(true);
});
