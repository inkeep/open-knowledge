export interface FreezeRange {
  startOffset: number;
  endOffset: number;
  maxShift: number;
}

export function computeFreezeRange(
  scrollTop: number,
  containerTop: number,
  tableTop: number,
  tableHeight: number,
  headerHeight: number,
): FreezeRange | null {
  const maxShift = tableHeight - headerHeight;
  if (maxShift <= 0) return null;
  const startOffset = scrollTop + tableTop - containerTop;
  return { startOffset, endOffset: startOffset + maxShift, maxShift };
}

export function pinnedHeaderShiftPx(
  containerTop: number,
  tableRect: Pick<DOMRect, 'top' | 'bottom' | 'height'>,
  headerHeight: number,
): number {
  const range = computeFreezeRange(0, containerTop, tableRect.top, tableRect.height, headerHeight);
  if (!range || tableRect.bottom <= containerTop) return 0;
  return Math.max(0, Math.min(-range.startOffset, range.maxShift));
}

// precedent #project-scope-as-one-unit app-wide: holds rendered chunk elements, which a project switch discards with the editor.
const skippedChunks = new WeakSet<Element>();

export function setChunkRenderingSkipped(chunk: Element, skipped: boolean): void {
  if (skipped) skippedChunks.add(chunk);
  else skippedChunks.delete(chunk);
}

export interface FreezableTable {
  table: HTMLTableElement;
  wrapper: HTMLElement;
  headerRow: HTMLTableRowElement;
}

export function freezableTables(editorDom: Element): FreezableTable[] {
  const tables: FreezableTable[] = [];
  if (!editorDom.getElementsByClassName('tableWrapper').item(0)) return tables;
  for (const table of editorDom.querySelectorAll<HTMLTableElement>('.tableWrapper > table')) {
    const wrapper = table.parentElement;
    const headerRow = table.querySelector('tbody')?.rows[0];
    if (!wrapper || !headerRow) continue;
    if (!Array.from(headerRow.cells).some((c) => c.tagName === 'TH')) continue;
    if (isRenderingSkipped(table, editorDom)) continue;
    tables.push({ table, wrapper, headerRow });
  }
  return tables;
}

function isRenderingSkipped(table: HTMLTableElement, editorDom: Element): boolean {
  for (let el = table.parentElement; el && el !== editorDom; el = el.parentElement) {
    if (skippedChunks.has(el) && !el.matches('.ok-chunk-wrapper[data-ok-selection-block]')) {
      return true;
    }
  }
  return false;
}

export interface PinnedHeaderBand {
  headerRow: HTMLTableRowElement;
  overlapPx: number;
}

export function pinnedHeaderBands(editorDom: Element, containerTop: number): PinnedHeaderBand[] {
  const bands: PinnedHeaderBand[] = [];
  for (const { table, headerRow } of freezableTables(editorDom)) {
    const tableRect = table.getBoundingClientRect();
    const headerHeight = headerRow.getBoundingClientRect().height;
    const shift = pinnedHeaderShiftPx(containerTop, tableRect, headerHeight);
    if (shift <= 0) continue;
    bands.push({ headerRow, overlapPx: tableRect.top + shift + headerHeight - containerTop });
  }
  return bands;
}

export function overlapOutsideAnchorHeader(
  bands: readonly PinnedHeaderBand[],
  anchor: () => Node | null,
): number {
  let overlap = 0;
  let anchorNode: Node | null | undefined;
  for (const { headerRow, overlapPx } of bands) {
    if (anchorNode === undefined) anchorNode = anchor();
    if (anchorNode && headerRow.contains(anchorNode)) continue;
    overlap = Math.max(overlap, overlapPx);
  }
  return overlap;
}

export function pinnedHeaderOverlapPx(
  editorDom: Element,
  containerTop: number,
  anchor: () => Node | null,
): number {
  return overlapOutsideAnchorHeader(pinnedHeaderBands(editorDom, containerTop), anchor);
}
