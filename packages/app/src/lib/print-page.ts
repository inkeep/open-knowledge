import { OPT_OUT_ATTR } from '@/editor/clipboard/clipboard-sanitize';

const PRINT_FRAME_ATTR = 'data-ok-print-frame';
const LOAD_LIMIT_MS = 10_000;
const CHROME = [
  `[${OPT_OUT_ATTR}]`,
  '.collaboration-cursor__caret',
  '.collaboration-cursor__selection',
  '.ProseMirror-gapcursor',
  '.ProseMirror-separator',
  'button:not([role="tab"])',
].join(', ');
const PRINT_STYLE = [
  '@page { margin: 16mm; }',
  'html, body { background: #fff; height: auto; overflow: visible; }',
  'body { margin: 0; }',
  ':root .tiptap-editor { display: block; height: auto; overflow: visible; }',
  ':root .tiptap-editor > .ProseMirror { margin: 0; padding: 0; width: auto; height: auto; outline: none; }',
  ':root .ProseMirror .ok-chunk-wrapper { content-visibility: visible; }',
  ':root .ProseMirror [data-component-type="mermaid"], :root .ProseMirror .mw-svg-host { height: auto; min-height: 0; }',
  ':root .ProseMirror .mw-svg-host > svg { height: auto; }',
].join('\n');

function settled(target: EventTarget): Promise<void> {
  return new Promise((resolve) => {
    target.addEventListener('load', () => resolve(), { once: true });
    target.addEventListener('error', () => resolve(), { once: true });
  });
}

function withinLimit(work: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    work.then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, LOAD_LIMIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

function waitForDiagrams(content: HTMLElement): Promise<void> {
  const pending = '.mermaid-rendering[data-component-type="mermaid"]';
  if (!content.querySelector(pending)) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    function check() {
      if (!content.checkVisibility()) {
        observer.disconnect();
        reject(new Error('The page closed before its diagrams were ready to print'));
      } else if (!content.querySelector(pending)) {
        observer.disconnect();
        resolve();
      }
    }
    observer.observe(content.ownerDocument.documentElement, {
      subtree: true,
      childList: true,
      attributeFilter: ['class', 'style', 'hidden'],
    });
    check();
  });
}

function printableCopy(content: HTMLElement, into: Document, title: string): HTMLElement {
  const copy = into.importNode(content, true);
  for (const chrome of copy.querySelectorAll(CHROME)) chrome.remove();
  for (const node of [copy, ...copy.querySelectorAll('[contenteditable]')])
    node.removeAttribute('contenteditable');
  for (const node of copy.querySelectorAll('.is-empty, [data-placeholder]')) {
    node.classList.remove('is-empty');
    node.removeAttribute('data-placeholder');
  }
  if (copy.firstElementChild?.tagName !== 'H1') {
    const heading = into.createElement('h1');
    heading.textContent = title;
    copy.prepend(heading);
  }
  const wrapper = into.createElement('div');
  wrapper.className = 'tiptap-editor';
  wrapper.append(copy);
  return wrapper;
}

function focusRestorer(resolveTrigger: () => HTMLElement | null): () => void {
  const before = document.activeElement;
  return () => {
    const target =
      resolveTrigger() ?? (before instanceof HTMLElement && before.isConnected ? before : null);
    target?.focus();
  };
}

export async function printPageContent(
  content: HTMLElement,
  title: string,
  resolveTrigger: () => HTMLElement | null,
): Promise<void> {
  const restoreFocus = focusRestorer(resolveTrigger);
  await waitForDiagrams(content);
  for (const stale of document.querySelectorAll(`iframe[${PRINT_FRAME_ATTR}]`)) stale.remove();
  const frame = document.createElement('iframe');
  frame.setAttribute(PRINT_FRAME_ATTR, '');
  frame.setAttribute('aria-hidden', 'true');
  frame.tabIndex = -1;
  frame.style.cssText =
    'position: fixed; inset-inline-start: 0; bottom: 0; width: 0; height: 0; border: 0; opacity: 0; pointer-events: none;';
  document.body.append(frame);
  const closeFrame = () => {
    frame.remove();
    restoreFocus();
  };
  const view = frame.contentWindow;
  const page = frame.contentDocument;
  if (view === null || page === null) {
    closeFrame();
    throw new Error('the print frame has no document');
  }
  page.title = title;
  page.documentElement.lang = document.documentElement.lang;
  page.documentElement.dir = document.documentElement.dir;
  const loads: Promise<void>[] = [];
  for (const sheet of document.querySelectorAll('link[rel="stylesheet"], style')) {
    const copy = page.importNode(sheet, true);
    if (copy.tagName === 'LINK') loads.push(settled(copy));
    page.head.append(copy);
  }
  const style = page.createElement('style');
  style.textContent = PRINT_STYLE;
  page.head.append(style);
  page.body.append(printableCopy(content, page, title));
  for (const image of page.images) if (!image.complete) loads.push(settled(image));
  await withinLimit(Promise.all([...loads, page.fonts.ready]));
  if (!frame.isConnected) return;
  view.addEventListener('afterprint', closeFrame, { once: true });
  view.focus();
  view.print();
}
