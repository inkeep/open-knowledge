import { afterEach } from 'vitest';
import { commands } from 'vitest/browser';

type PageWindow = Window & typeof globalThis;

interface PageLoad {
  readonly type: NavigationType;
  readonly url: string;
}

type SourcePath = `/src/${string}.${'ts' | 'tsx'}`;

interface PageRealmHooks {
  readonly loads: PageLoad[];
  readonly load: (path: SourcePath) => Promise<unknown>;
}

type BootedWindow = PageWindow & { __okPageRealm?: PageRealmHooks };

export interface OpenedPage {
  readonly window: PageWindow;
  load<Module>(path: SourcePath): Promise<Module>;
  loads(): readonly PageLoad[];
}

const PAGE_DOCUMENT = `<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
globalThis.__vitest_browser_runner__ = { wrapDynamicImport: (load) => load() };
const loads = [];
navigation.addEventListener('navigate', (event) => {
  if (event.destination.sameDocument) return;
  loads.push({ type: event.navigationType, url: event.destination.url });
  event.preventDefault();
});
window.__okPageRealm = { loads, load: (path) => import(path) };
</script></body></html>`;

const openFrames: HTMLIFrameElement[] = [];

export async function openPage(address: string): Promise<OpenedPage> {
  const url = new URL(address, window.location.origin);
  await commands.servePathBytes({
    pathname: url.pathname,
    contentType: 'text/html',
    body: PAGE_DOCUMENT,
  });
  const frame = document.createElement('iframe');
  const loaded = new Promise<void>((resolve) => {
    frame.addEventListener('load', () => resolve(), { once: true });
  });
  frame.src = url.href;
  document.body.append(frame);
  openFrames.push(frame);
  await loaded;
  const pageWindow = frame.contentWindow as BootedWindow | null;
  if (pageWindow === null) throw new Error(`the page at ${url.href} has no window`);
  const hooks = pageWindow.__okPageRealm;
  if (hooks === undefined)
    throw new Error(`the page at ${url.href} loaded without booting its realm`);
  return {
    window: pageWindow,
    load: <Module>(path: SourcePath) => hooks.load(path) as Promise<Module>,
    loads: () => hooks.loads.map((load) => ({ ...load })),
  };
}

export function answerPageFetchFromTestRealm(page: OpenedPage): void {
  const PageResponse = page.window.Response;
  const PageTypeError = page.window.TypeError;
  page.window.fetch = async (input, init) => {
    let answer: Response;
    try {
      answer = await globalThis.fetch(input, init);
    } catch (error) {
      if (error instanceof TypeError) throw new PageTypeError(error.message);
      throw error;
    }
    const body = answer.body === null ? null : await answer.arrayBuffer();
    return new PageResponse(body, {
      status: answer.status,
      statusText: answer.statusText,
      headers: [...answer.headers],
    });
  };
}

afterEach(async () => {
  for (const frame of openFrames.splice(0)) frame.remove();
  await commands.stopServingPathBytes();
});
