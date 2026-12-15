import { act } from '@testing-library/react';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { fence, renderDiagramPage } from './mermaid-page.test-helper';

test('renders the latest source of a pending distant diagram without scrolling to it', async () => {
  const { editor, viewport } = await renderDiagramPage(
    ['Survey notes', fence('flowchart LR\nA[Old route] --> B[Camp]')].join('\n\n'),
    '.ProseMirror > p:first-child { height: 1200px }',
  );
  const paragraph = editor.view.dom.querySelector('p');
  const diagram = editor.view.dom.querySelector('[data-component-type="mermaid"]');
  if (!paragraph || !diagram) throw new Error('Missing survey paragraph or diagram');
  expect(diagram.getBoundingClientRect().top).toBeGreaterThan(
    viewport.getBoundingClientRect().bottom,
  );
  expect(diagram.querySelector('.mw-svg-host > svg')).toBeNull();

  act(() => {
    const pos = editor.state.doc.firstChild?.nodeSize;
    const block = pos === undefined ? null : editor.state.doc.nodeAt(pos);
    if (pos === undefined || block?.type.name !== 'jsxComponent') throw new Error('Missing fence');
    editor.view.dispatch(
      editor.state.tr.setNodeMarkup(pos, undefined, {
        ...block.attrs,
        props: { chart: 'flowchart LR\nA[Revised route] --> B[Camp]' },
      }),
    );
  });

  await expect.element(page.getByText('Camp', { exact: true })).toBeInTheDocument();
  const rendered = diagram.querySelector('.mw-svg-host > svg');
  expect(rendered?.textContent).toContain('Revised route');
  expect(rendered?.textContent).not.toContain('Old route');
  expect(viewport.scrollTop).toBe(0);
});
