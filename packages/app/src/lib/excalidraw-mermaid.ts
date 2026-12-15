import type { parseMermaidToExcalidraw as convert } from '@excalidraw/mermaid-to-excalidraw';
import { loadMermaidRuntime } from './mermaid-renderer';

export const parseMermaidToExcalidraw: typeof convert = async (...args) => {
  const runtime = await loadMermaidRuntime(document);
  return runtime.convert(...args);
};
