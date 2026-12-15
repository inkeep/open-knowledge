import { expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { loadMermaid } from './mermaid-renderer';

test('the drawing converter loads the shared renderer on demand and returns editable shapes', async ({
  onTestFinished,
}) => {
  const loads: HTMLScriptElement[] = [];
  const observer = new MutationObserver((rows) => {
    for (const row of rows) {
      for (const node of row.addedNodes) {
        if (node instanceof HTMLScriptElement && node.integrity.startsWith('sha384-'))
          loads.push(node);
      }
    }
  });
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  const { parseMermaidToExcalidraw } = await import('@excalidraw/mermaid-to-excalidraw');
  expect(loads).toHaveLength(0);
  const { elements } = await parseMermaidToExcalidraw('flowchart LR\nA[North] --> B[South]');
  expect(elements.filter((element) => element.type === 'rectangle')).toHaveLength(2);
  expect(elements.filter((element) => element.type === 'arrow')).toHaveLength(1);
  expect(loads).toHaveLength(1);
});

test('a brain switch retires pending and ready renderers across documents', async ({
  onTestFinished,
}) => {
  const original = getBrainScope();
  switchBrainScope({ brainPath: '/projects/harbor' });
  onTestFinished(() => switchBrainScope(original));
  const frame = document.createElement('iframe');
  document.body.append(frame);
  onTestFinished(() => frame.remove());
  const child = frame.contentDocument;
  if (!child) throw new Error('Expected a child document');
  const first = await loadMermaid(document);
  const pending = loadMermaid(child);
  const outcome = Promise.allSettled([pending]);
  switchBrainScope({ brainPath: '/projects/bay' });
  expect((await outcome)[0].status).toBe('rejected');

  const [next, other] = await Promise.all([loadMermaid(document), loadMermaid(child)]);
  expect(next).not.toBe(first);
  expect(other).not.toBe(next);
  expect(await loadMermaid(child)).toBe(other);
  const render = vi.spyOn(next, 'render');
  onTestFinished(() => render.mockRestore());
  const { parseMermaidToExcalidraw } = await import('@excalidraw/mermaid-to-excalidraw');
  const { elements } = await parseMermaidToExcalidraw('flowchart LR\nA[Harbor] --> B[Bay]');
  expect(elements.filter((element) => element.type === 'arrow')).toHaveLength(1);
  expect(render).toHaveBeenCalled();
});
