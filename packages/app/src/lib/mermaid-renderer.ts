import type { LayoutScript } from '../build/mermaid-layout-entry';
import { getBrainScopeSignal, registerBrainScopeReset } from './brain-scope';
import { createRetryingLoader } from './retrying-loader';

export class MermaidResourceLoadError extends Error {}

function loadElement(element: HTMLScriptElement | HTMLLinkElement, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    signal?.throwIfAborted();
    const finish = (error?: Error) => {
      element.onload = null;
      element.onerror = null;
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve();
    };
    const abort = () => finish(new Error('Diagram layout setup ended', { cause: signal?.reason }));
    signal?.addEventListener('abort', abort, { once: true });
    element.onload = () => finish();
    element.onerror = (event) =>
      finish(new MermaidResourceLoadError('Diagram layout resource unavailable', { cause: event }));
    element.ownerDocument.head.append(element);
  });
}

export function loadLayoutStylesheet(doc: Document, css: HTMLLinkElement, signal: AbortSignal) {
  const sheet = doc.createElement('link');
  sheet.rel = 'stylesheet';
  sheet.href = css.href;
  sheet.integrity = css.integrity;
  sheet.crossOrigin = css.crossOrigin;
  return loadElement(sheet, signal);
}

async function loadRuntime(doc: Document, signal?: AbortSignal) {
  const asset = await import('../build/mermaid-layout-entry.ts?layout-asset');
  signal?.throwIfAborted();
  const script: LayoutScript = doc.createElement('script');
  script.src = new URL(asset.url, import.meta.url).href;
  script.integrity = asset.integrity;
  try {
    await loadElement(script, signal);
    signal?.throwIfAborted();
    if (!script.renderer || !script.convert) throw new Error('Diagram layout renderer unavailable');
    return { renderer: script.renderer, convert: script.convert };
  } finally {
    script.remove();
  }
}

export async function loadMermaidInstance(doc: Document, signal: AbortSignal) {
  return (await loadRuntime(doc, signal)).renderer;
}

let hostLoaders = new WeakMap<Document, () => ReturnType<typeof loadRuntime>>();

registerBrainScopeReset(() => {
  hostLoaders = new WeakMap();
});

export function loadMermaidRuntime(doc: Document) {
  let load = hostLoaders.get(doc);
  if (!load) {
    const lifetime = getBrainScopeSignal();
    load = createRetryingLoader(() => loadRuntime(doc, lifetime));
    hostLoaders.set(doc, load);
  }
  return load();
}

export async function loadMermaid(doc: Document) {
  return (await loadMermaidRuntime(doc)).renderer;
}
