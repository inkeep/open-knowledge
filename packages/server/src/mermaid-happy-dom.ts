import { type MermaidModule, type MermaidParseApi, readyMermaid } from './mermaid-validator.ts';

export async function loadMermaidWithHappyDom(): Promise<MermaidParseApi> {
  const { Window } = await import('happy-dom');
  const win = new Window({
    url: 'http://localhost/',
    settings: {
      fetch: {
        interceptor: {
          beforeAsyncRequest: async ({ window }) => window.Response.error(),
        },
      },
    },
  });
  Object.defineProperty(win, 'HTMLLinkElement', {
    value: class extends win.HTMLElement {},
    configurable: true,
    writable: true,
  });
  const overrides: Record<string, unknown> = {
    window: win,
    document: win.document,
    navigator: win.navigator,
    location: win.location,
    DOMParser: win.DOMParser,
    Element: win.Element,
    Node: win.Node,
    SVGElement: win.SVGElement,
    HTMLElement: win.HTMLElement,
    MutationObserver: win.MutationObserver,
  };
  const saved = new Map<string, PropertyDescriptor | undefined>();
  try {
    for (const [key, value] of Object.entries(overrides)) {
      saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
      Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
    return await readyMermaid((await import('mermaid')).default as MermaidModule);
  } finally {
    for (const [key, desc] of saved) {
      if (desc) {
        Object.defineProperty(globalThis, key, desc);
      } else {
        delete (globalThis as Record<string, unknown>)[key];
      }
    }
  }
}
