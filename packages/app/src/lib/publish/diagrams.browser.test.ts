import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import { Editor } from '@tiptap/core';
import { expect, test } from 'vitest';
import { sharedExtensions } from '@/editor/extensions/shared';
import { drawDiagrams } from './diagrams';

test('publish draws both themes with one host renderer and omits only invalid diagrams', async ({
  onTestFinished,
}) => {
  const charts = ['sankey-beta\nRiver,Coast,2', 'flowchart LR\nA[West] --> B[East]'];
  const fence = (code: string) => ['```mermaid', code, '```'].join('\n');
  const manager = new MarkdownManager({ extensions: sharedExtensions });
  function open(markdown: string) {
    const editor = new Editor({ extensions: sharedExtensions, content: manager.parse(markdown) });
    onTestFinished(() => editor.destroy());
    return editor;
  }
  const loads: HTMLScriptElement[] = [];
  const observer = new MutationObserver((rows) => {
    for (const row of rows) {
      for (const el of row.addedNodes) {
        if (el instanceof HTMLScriptElement && el.integrity.startsWith('sha384-')) loads.push(el);
      }
    }
  });
  observer.observe(document.head, { childList: true });
  onTestFinished(() => observer.disconnect());
  expect(await drawDiagrams(open('Survey notes'))).toEqual([]);
  expect(loads).toHaveLength(0);
  const mixed = open(['flowchart LR\nA[', ...charts, charts[0]].map(fence).join('\n\n'));
  const [variants, other] = await Promise.all([
    drawDiagrams(mixed),
    drawDiagrams(open(fence(charts[1]))),
  ]);
  expect(variants.map((item) => item.sourceHash)).toEqual(
    await Promise.all(charts.map((chart) => sha256Hex(new TextEncoder().encode(chart)))),
  );
  expect(other).toHaveLength(1);
  for (const [i, variant] of variants.entries()) {
    for (const svg of [variant.light, variant.dark]) {
      const drawing = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
      expect(drawing.localName).toBe('svg');
      expect(drawing.textContent).toContain(i === 0 ? 'River' : 'West');
    }
    expect(variant.dark).not.toEqual(variant.light);
  }
  expect(loads).toHaveLength(1);
});
