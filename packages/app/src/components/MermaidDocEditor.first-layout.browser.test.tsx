import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { hasRenderedLabel, observeDiagramBounds } from '@/editor/mermaid-page.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { MermaidDocEditor } from './MermaidDocEditor';

test('a standalone Mermaid file opens without measuring temporary drawings in the editor document', async ({
  onTestFinished,
}) => {
  const websocketProvider = new HocuspocusProviderWebsocket({
    url: 'ws://127.0.0.1:1',
    autoConnect: false,
  });
  onTestFinished(() => websocketProvider.destroy());
  const documentPath = 'crossing.mmd';
  const provider = new HocuspocusProvider({ name: documentPath, websocketProvider });
  onTestFinished(() => provider.document.destroy());
  onTestFinished(() => provider.destroy());
  provider.document.getText('source').insert(0, 'flowchart TD\nA[North bank] --> B[South bank]\n');

  const measurements = new Map<SVGSVGElement, Document>();
  observeDiagramBounds((drawing) => {
    if (hasRenderedLabel(drawing, 'North bank')) measurements.set(drawing, drawing.ownerDocument);
  });
  const view = renderWithI18n(
    <MermaidDocEditor documentPath={documentPath} provider={provider} isSourceMode={false} />,
  );
  onTestFinished(() => view.unmount());

  const diagram = page.getByRole('region', { name: 'Mermaid diagram' });
  const north = diagram.getByText('North bank', { exact: true });
  await expect.element(north).toBeVisible();
  await expect.element(diagram.getByText('South bank', { exact: true })).toBeVisible();
  const published = north.element().closest('svg');
  if (!published) throw new Error('Missing rendered diagram');

  const temporary = [...measurements].filter(([drawing]) => drawing !== published);
  expect(temporary.length, 'measured temporary drawings').toBeGreaterThan(0);
  const inEditor = temporary.filter(([, owner]) => owner === published.ownerDocument);
  expect(inEditor.length, 'temporary drawings measured in the editor document').toBe(0);
});
