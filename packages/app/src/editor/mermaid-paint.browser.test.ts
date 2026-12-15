import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { fence, renderDiagramPage } from './mermaid-page.test-helper';

test('two Sankey diagrams keep their own painted link gradients', async () => {
  const chart = (from: string) => fence(`sankey-beta\n${from},Coast,2`);
  const diagrams = [];
  for (const shore of ['West', 'East']) {
    const { editor } = await renderDiagramPage(chart(shore));
    await expect.element(page.getByText(`${shore} 2`, { exact: true })).toBeVisible();
    diagrams.push(editor.view.dom);
  }
  const gradients = Array.from(diagrams, (diagram) => {
    const path = diagram.querySelector<SVGPathElement>('.mw-svg-host svg .link path');
    if (!path) throw new Error('Missing Sankey link');
    const id = /#([^)"']+)/.exec(getComputedStyle(path).stroke)?.[1];
    if (!id) throw new Error('Sankey link has no paint reference');
    const gradient = document.getElementById(id);
    expect(gradient?.closest('svg')).toBe(path.ownerSVGElement);
    expect(gradient?.querySelectorAll('stop').length).toBeGreaterThan(1);
    return id;
  });
  expect(new Set(gradients).size).toBe(2);
});
