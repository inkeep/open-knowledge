import type { MermaidLike } from '@visimer/dom';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { loadLayoutStylesheet, loadMermaidInstance } from '@/lib/mermaid-renderer';

const SETUP_LIMIT_MS = 10_000;

function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function openSurface(doc: Document) {
  const frame = doc.createElement('iframe');
  frame.inert = true;
  frame.tabIndex = -1;
  frame.setAttribute('aria-hidden', 'true');
  frame.className = 'invisible pointer-events-none fixed inset-0 size-full border-0 print:hidden';
  doc.body.append(frame);
  const lifetime = new AbortController();
  const ready = (async () => {
    const surface = frame.contentDocument;
    if (!surface) throw new Error('Diagram layout document unavailable');
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(SETUP_LIMIT_MS)]);
    const sheets = Array.from(
      doc.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
      (css) => loadLayoutStylesheet(surface, css, signal),
    );
    for (const css of doc.head.querySelectorAll('style[data-vite-dev-id]')) {
      const style = surface.createElement('style');
      style.textContent = css.textContent;
      surface.head.append(style);
    }
    const [renderer] = await until(
      Promise.all([loadMermaidInstance(surface, signal), ...sheets]),
      signal,
    );
    return { surface, renderer };
  })();
  return {
    ready,
    signal: lifetime.signal,
    close() {
      lifetime.abort();
      frame.remove();
    },
  };
}

type Surface = ReturnType<typeof openSurface>;
interface Batch {
  users: number;
  surface?: Surface;
}
const batches = new Map<Document | HTMLElement, Batch>();
registerBrainScopeReset(() => {
  for (const batch of batches.values()) batch.surface?.close();
  batches.clear();
});

const definitionSelector = 'linearGradient[id],radialGradient[id],marker[id],title[id],desc[id]';
const iriAttributes = ['fill', 'stroke', 'marker-start', 'marker-mid', 'marker-end'] as const;

function localizeReferences(svg: SVGSVGElement, locationPrefix: string) {
  const names = new Map<string, string>();
  for (const def of svg.querySelectorAll(definitionSelector)) {
    const old = def.id;
    if (!old.includes(svg.id) && svg.querySelectorAll(`#${CSS.escape(old)}`).length === 1) {
      def.id = `${svg.id}-${old}`;
      names.set(old, def.id);
    }
  }
  for (const attr of ['aria-labelledby', 'aria-describedby']) {
    const ids = svg.getAttribute(attr);
    if (ids)
      svg.setAttribute(
        attr,
        ids
          .split(/\s+/)
          .map((id) => names.get(id) ?? id)
          .join(' '),
      );
  }
  for (const attr of iriAttributes) {
    for (const el of svg.querySelectorAll(`[${attr}]`)) {
      const ref = /^url\(([^#]*)#([\w.-]+)\)$/.exec(el.getAttribute(attr) ?? '');
      if (!ref || (ref[1] && ref[1] !== locationPrefix)) continue;
      const id = names.get(ref[2]) ?? ref[2];
      if ((id !== ref[2] || ref[1]) && svg.querySelectorAll(`#${CSS.escape(id)}`).length === 1)
        el.setAttribute(attr, `url(#${id})`);
    }
  }
}

export function registerFirstLayout(owner: Document | HTMLElement) {
  const doc = owner.ownerDocument === null ? owner : owner.ownerDocument;
  const batch: Batch = batches.get(owner) ?? { users: 0 };
  batches.set(owner, batch);
  batch.users++;
  let cold = true;
  let generation = 0;
  let surface: Surface | undefined;
  let prepared: Awaited<Surface['ready']> | undefined;
  let prefix: string | undefined;
  function dropSurface() {
    if (surface && batch.surface === surface) {
      surface.close();
      batch.surface = undefined;
    }
    surface = undefined;
  }
  function finish(container?: HTMLElement) {
    if (!cold) return;
    if (prefix !== undefined && container) {
      const svg = container.querySelector<SVGSVGElement>('.mw-svg-host > svg');
      if (svg) localizeReferences(svg, prefix);
    }
    cold = false;
    generation++;
    if (!container) dropSurface();
    prepared = undefined;
    surface = undefined;
    if (--batch.users === 0) {
      batch.surface?.close();
      batch.surface = undefined;
      if (batches.get(owner) === batch) batches.delete(owner);
    }
  }
  return {
    finish,
    get cold() {
      return cold;
    },
    prepare() {
      surface = batch.surface ??= openSurface(doc);
      return surface.ready
        .then((value) => {
          if (cold) prepared = value;
        })
        .catch((error: unknown) => {
          dropSurface();
          if (cold) console.warn('[Mermaid] diagram layout unavailable:', error);
        });
    },
    renderer(direct: MermaidLike): MermaidLike {
      let config: Record<string, unknown> = {};
      let chain = Promise.resolve();
      return {
        initialize(next) {
          config = next;
        },
        parse: (code, options) => direct.parse(code, options),
        render(id, code) {
          const version = ++generation;
          const current = config;
          const check = () => {
            if (version !== generation) throw new DOMException('Diagram replaced', 'AbortError');
          };
          const drawDirect = () => {
            check();
            direct.initialize(current);
            return direct.render(id, code);
          };
          if (!cold || !prepared || !surface) return drawDirect();
          const lifetime = surface.signal;
          const { surface: child, renderer } = prepared;
          const draw = chain.then(async () => {
            check();
            child.documentElement.lang = doc.documentElement.lang;
            child.documentElement.dir = doc.documentElement.dir;
            child.documentElement.className = doc.documentElement.className;
            child.body.className = doc.body.className;
            const fontFallback = (error: unknown) => {
              check();
              console.warn('[Mermaid] diagram layout fonts unavailable:', error);
              dropSurface();
              return drawDirect();
            };
            const fontDeadline = () =>
              AbortSignal.any([lifetime, AbortSignal.timeout(SETUP_LIMIT_MS)]);
            try {
              const body = getComputedStyle(child.body);
              const font = `${body.fontStyle} ${body.fontWeight} ${body.fontSize} ${body.fontFamily}`;
              await until(child.fonts.load(font, code), fontDeadline());
            } catch (error) {
              return fontFallback(error);
            }
            check();
            renderer.initialize(current);
            try {
              let result = await renderer.render(id, code);
              check();
              const fontsLoading = child.fonts.status === 'loading';
              try {
                const fonts = fontDeadline();
                await until(child.fonts.ready, fonts);
                check();
                const hostFaces = [...doc.fonts];
                const loads = [];
                for (const face of child.fonts) {
                  if (face.status === 'error') throw new Error('Diagram font unavailable');
                  if (face.status !== 'loaded') continue;
                  const hostFace = hostFaces.find(
                    (host) =>
                      host.family === face.family &&
                      host.weight === face.weight &&
                      host.style === face.style &&
                      host.stretch === face.stretch &&
                      host.unicodeRange === face.unicodeRange,
                  );
                  if (!hostFace) throw new Error('Diagram font missing from editor');
                  loads.push(hostFace.load());
                }
                await until(Promise.all(loads), fonts);
                await until(doc.fonts.ready, fonts);
              } catch (error) {
                return fontFallback(error);
              }
              check();
              if (fontsLoading) result = await renderer.render(id, code);
              check();
              const css = result.svg.match(/<style\b[^>]*>([\s\S]*?)<\/style>/gi) ?? [];
              if (
                css.some((sheet) =>
                  [...sheet.matchAll(/url\(\s*['"]?[^)#]*#([\w.-]+)/g)].some(
                    (ref) => !ref[1].includes(id),
                  ),
                )
              ) {
                return drawDirect();
              }
              prefix = CSS.escape(
                child.location.protocol +
                  '//' +
                  child.location.host +
                  child.location.pathname +
                  child.location.search,
              );
              return { svg: result.svg };
            } catch (error) {
              check();
              if (error && typeof error === 'object' && 'message' in error)
                throw new Error(String(error.message), { cause: error });
              throw error;
            }
          });
          chain = draw.then(
            () => undefined,
            () => undefined,
          );
          return draw;
        },
      };
    },
  };
}
