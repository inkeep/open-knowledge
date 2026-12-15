import { sha256Hex } from '@inkeep/openknowledge-core/uploads';
import type { Editor } from '@tiptap/core';
import { mermaidConfigFor } from '@/editor/components/Mermaid';
import { loadMermaid } from '@/lib/mermaid-renderer';
import type { PublishDiagram } from './site-api';

type MermaidModule = typeof import('mermaid').default;

function mermaidChartsOf(editor: Editor): string[] {
  const charts: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent' || node.attrs.componentName !== 'MermaidFence')
      return true;
    const props = node.attrs.props as Record<string, unknown> | undefined;
    const chart = props?.chart;
    if (typeof chart === 'string' && chart.trim() !== '') charts.push(chart);
    return false;
  });
  return charts;
}

function mermaidSourceHash(chart: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(chart.replace(/\r\n?/g, '\n').trim()));
}

async function drawOne(
  mermaid: MermaidModule,
  mode: 'light' | 'dark',
  chart: string,
  index: number,
): Promise<string | undefined> {
  try {
    mermaid.initialize(mermaidConfigFor(mode) as Parameters<MermaidModule['initialize']>[0]);
    const { svg } = await mermaid.render(`ok-publish-${mode}-${index}-${Date.now()}`, chart);
    return svg;
  } catch (error) {
    console.warn(
      '[publish] a diagram did not draw',
      error instanceof Error ? error.name : typeof error,
    );
    return undefined;
  }
}

export async function drawDiagrams(editor: Editor): Promise<PublishDiagram[]> {
  const charts = mermaidChartsOf(editor);
  if (charts.length === 0) return [];
  const mermaid = await loadMermaid(document);
  const drawn = new Map<string, PublishDiagram>();
  let index = 0;
  for (const chart of charts) {
    const sourceHash = await mermaidSourceHash(chart);
    if (drawn.has(sourceHash)) continue;
    const light = await drawOne(mermaid, 'light', chart, index);
    const dark = await drawOne(mermaid, 'dark', chart, index);
    index += 1;
    if (light !== undefined && dark !== undefined)
      drawn.set(sourceHash, { sourceHash, light, dark });
  }
  return [...drawn.values()];
}
