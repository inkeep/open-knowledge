import { CLOUD_LOCAL_RENDER_SCHEME } from '@inkeep/openknowledge-core/desktop-bridge';
import { t } from '@lingui/core/macro';
import { withPageLinks } from '@/lib/local-render';
import { URL_SCHEME_ATTRS } from './clipboard-sanitize.ts';
import { notifyPasteDegraded } from './paste-failure-toast.ts';

const SCHEME_PREFIX = `${CLOUD_LOCAL_RENDER_SCHEME}:`;
const UNKNOWN_LOCAL_URL = new RegExp(`${CLOUD_LOCAL_RENDER_SCHEME}:[^\\s"'<>\`)]*`, 'gi');
const URL_ATTR_SELECTOR = [...URL_SCHEME_ATTRS]
  .map((name) => `[${name.replace(':', '\\:')}]`)
  .join(',');

interface TransferData {
  readonly types: readonly string[];
  getData(type: string): string;
}

interface WritableTransferData extends TransferData {
  setData(type: string, value: string): void;
}

function carriesLocalRenderUrl(value: string): boolean {
  return value.toLowerCase().includes(SCHEME_PREFIX);
}

function withoutLocalRenderUrls(value: string): string {
  if (!carriesLocalRenderUrl(value)) return value;
  return withPageLinks(value).replace(UNKNOWN_LOCAL_URL, '');
}

export function transferCarriesLocalRenderUrl(transfer: TransferData): boolean {
  return transfer.types.some((type) => carriesLocalRenderUrl(transfer.getData(type)));
}

export function refuseLocalRenderUrls(): void {
  notifyPasteDegraded(
    'local-render-url',
    t`This contains a link that only works in the window it came from, so nothing was added.`,
  );
}

export function relinkLocalCopies(root: Element): void {
  for (const element of [root, ...root.querySelectorAll(URL_ATTR_SELECTOR)]) {
    for (const attr of Array.from(element.attributes)) {
      if (!URL_SCHEME_ATTRS.has(attr.name)) continue;
      const linked = withPageLinks(attr.value);
      if (linked !== attr.value) element.setAttribute(attr.name, linked);
    }
  }
}

function cleanTransfer(transfer: WritableTransferData): void {
  for (const type of transfer.types) {
    const value = transfer.getData(type);
    const cleaned = withoutLocalRenderUrls(value);
    if (cleaned !== value) transfer.setData(type, cleaned);
  }
}

function selectionHtml(selection: Selection): string {
  const container = document.createElement('div');
  for (let index = 0; index < selection.rangeCount; index += 1) {
    container.append(selection.getRangeAt(index).cloneContents());
  }
  return container.innerHTML;
}

function cleanBrowserDrag(event: DragEvent): void {
  if (event.dataTransfer !== null) cleanTransfer(event.dataTransfer);
}

function cleanBrowserCopy(event: ClipboardEvent): void {
  const transfer = event.clipboardData;
  const selection = document.getSelection();
  if (event.defaultPrevented || transfer === null || selection === null) return;
  if (selection.isCollapsed) return;
  const html = selectionHtml(selection);
  if (!carriesLocalRenderUrl(html)) return;
  event.preventDefault();
  transfer.setData('text/html', withoutLocalRenderUrls(html));
  transfer.setData('text/plain', withoutLocalRenderUrls(selection.toString()));
}

if (typeof document !== 'undefined') {
  document.addEventListener('dragstart', cleanBrowserDrag, true);
  document.addEventListener('copy', cleanBrowserCopy);
}
