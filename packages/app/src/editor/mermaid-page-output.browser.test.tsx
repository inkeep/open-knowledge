import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { printPageContent } from '@/lib/print-page';
import { fence, renderDiagramPage } from './mermaid-page.test-helper';

test('shows progress for pending diagrams and draws the next fence after malformed source', async () => {
  const { editor } = await renderDiagramPage(
    [
      fence('flowchart LR\nA['),
      'Reading notes',
      fence('flowchart LR\nA[Next station] --> B[Harbor]'),
    ].join('\n\n'),
    '.ProseMirror > p { height: 1200px }',
  );
  const pending = editor.view.dom.querySelectorAll('[data-component-type="mermaid"]');
  const pendingFeedback = pending[0] instanceof HTMLElement ? pending[0].innerText : '';
  await expect
    .element(
      page.getByRole('alert').getByText('Mermaid diagram failed to render.', { exact: true }),
    )
    .toBeVisible();
  await expect.element(page.getByText('Next station', { exact: true })).toBeInTheDocument();
  expect(pending[1]?.querySelector('.mw-svg-host > svg')?.textContent).toContain('Harbor');
  expect(pendingFeedback).toContain('Loading preview');
});

test('a PDF requested during drawing contains the diagram and the failure for a malformed fence', async ({
  onTestFinished,
}) => {
  const { editor } = await renderDiagramPage(
    [
      'Field notes',
      fence('flowchart LR\nA['),
      fence('flowchart LR\nA[West harbor] --> B[East harbor]'),
    ].join('\n\n'),
  );
  expect(editor.view.dom.querySelector('.mermaid-rendering')).not.toBeNull();
  expect(editor.view.dom.querySelector('.mw-svg-host > svg')).toBeNull();
  const printed: Document[] = [];
  const frames = new MutationObserver(() => {
    const frame = document.querySelector<HTMLIFrameElement>('iframe[data-ok-print-frame]');
    if (frame?.contentWindow) {
      const output = frame.contentDocument;
      if (output)
        frame.contentWindow.print = () => {
          printed.push(output);
        };
    }
  });
  frames.observe(document.body, { childList: true });
  onTestFinished(() => {
    frames.disconnect();
    document.querySelector('iframe[data-ok-print-frame]')?.remove();
  });
  await printPageContent(editor.view.dom, 'Field notes', () => null);
  expect(printed).toHaveLength(1);
  const content = printed[0]?.body;
  expect(
    content?.querySelector('.mw-svg-host > svg')?.textContent ?? '',
    'the PDF snapshot must contain the queued drawing',
  ).toContain('West harbor');
  expect(content?.querySelector('[role="alert"]')?.textContent).toContain(
    'Mermaid diagram failed to render.',
  );
  expect(content?.querySelector('.mermaid-rendering')).toBeNull();
});
