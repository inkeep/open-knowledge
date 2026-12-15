import type { NestedRowState } from './file-tree-nesting';
import { fileTreeCaretHitAreaCss } from './file-tree-shared';

const OK_NEST_TOGGLE_ATTR = 'data-ok-nest-toggle';
const OK_NESTED_FILE_ATTR = 'data-ok-nested-file';
const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';
const STAMPED_ATTRIBUTES = ['aria-expanded', 'aria-level', 'aria-posinset', 'aria-setsize'];

const NEST_TOGGLE_SELECTOR = `[data-type='item'] > [${OK_NEST_TOGGLE_ATTR}]`;

export const FILE_TREE_NESTED_FILES_CSS = `
  ${NEST_TOGGLE_SELECTOR} {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: var(--trees-icon-width);
    color: var(--trees-fg-muted);
    fill: currentColor;
    cursor: default;
  }
  ${fileTreeCaretHitAreaCss(NEST_TOGGLE_SELECTOR)}
  [data-type='item'][aria-expanded='false'] > [${OK_NEST_TOGGLE_ATTR}] > svg {
    transform: rotate(-90deg);
  }
  [data-type='item'][${OK_NESTED_FILE_ATTR}] > [data-item-section='icon'] {
    margin-inline-start: calc(var(--trees-icon-width) + var(--trees-item-row-gap));
  }
`;

type RenderedValues = WeakMap<Element, Map<string, string | null>>;

function stamp(
  renderedValues: RenderedValues,
  row: HTMLElement,
  name: string,
  value: string,
): void {
  let saved = renderedValues.get(row);
  if (saved === undefined) {
    saved = new Map();
    renderedValues.set(row, saved);
  }
  if (!saved.has(name)) saved.set(name, row.getAttribute(name));
  if (row.getAttribute(name) !== value) row.setAttribute(name, value);
}

function restore(renderedValues: RenderedValues, row: HTMLElement, name: string): void {
  const saved = renderedValues.get(row);
  if (saved === undefined || !saved.has(name)) return;
  const rendered = saved.get(name) ?? null;
  saved.delete(name);
  if (rendered === null) row.removeAttribute(name);
  else if (row.getAttribute(name) !== rendered) row.setAttribute(name, rendered);
}

function createToggle(document: Document): HTMLElement {
  const toggle = document.createElement('span');
  toggle.setAttribute(OK_NEST_TOGGLE_ATTR, '');
  toggle.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '16');
  svg.setAttribute('height', '16');
  const use = document.createElementNS(SVG_NAMESPACE, 'use');
  use.setAttribute('href', '#file-tree-icon-chevron');
  svg.append(use);
  toggle.append(svg);
  return toggle;
}

function placeToggle(row: HTMLElement): void {
  const icon = row.querySelector<HTMLElement>(':scope > [data-item-section="icon"]');
  if (icon === null) return;
  const toggle =
    row.querySelector<HTMLElement>(`:scope > [${OK_NEST_TOGGLE_ATTR}]`) ??
    createToggle(row.ownerDocument);
  if (icon.previousElementSibling !== toggle) icon.before(toggle);
}

function removeToggle(row: HTMLElement): void {
  row.querySelector(`:scope > [${OK_NEST_TOGGLE_ATTR}]`)?.remove();
}

function applyRow(
  renderedValues: RenderedValues,
  row: HTMLElement,
  state: NestedRowState | undefined,
): void {
  const stampRow = (name: string, value: string) => stamp(renderedValues, row, name, value);
  const restoreRow = (name: string) => restore(renderedValues, row, name);
  if (state === undefined || row.dataset.fileTreeStickyRow === 'true') {
    for (const name of STAMPED_ATTRIBUTES) restoreRow(name);
    row.removeAttribute(OK_NESTED_FILE_ATTR);
    removeToggle(row);
    return;
  }
  stampRow('aria-posinset', String(state.posInSet));
  stampRow('aria-setsize', String(state.setSize));
  if (state.kind === 'nested') {
    stampRow('aria-level', String(state.level));
    row.setAttribute(OK_NESTED_FILE_ATTR, '');
  } else {
    restoreRow('aria-level');
    row.removeAttribute(OK_NESTED_FILE_ATTR);
  }
  if (state.kind === 'page') {
    stampRow('aria-expanded', state.expanded ? 'true' : 'false');
    placeToggle(row);
  } else {
    restoreRow('aria-expanded');
    removeToggle(row);
  }
}

function applyNestedFileRows(
  renderedValues: RenderedValues,
  root: ParentNode,
  states: ReadonlyMap<string, NestedRowState>,
): void {
  for (const row of root.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]')) {
    applyRow(renderedValues, row, states.get(row.dataset.itemPath ?? ''));
  }
}

export function nestToggleRowPath(event: Event): string | null {
  for (const target of event.composedPath()) {
    if (!(target instanceof HTMLElement)) continue;
    if (!target.hasAttribute(OK_NEST_TOGGLE_ATTR)) continue;
    return target.closest<HTMLElement>('[data-item-path]')?.dataset.itemPath ?? null;
  }
  return null;
}

function forgetRenderedValues(
  renderedValues: RenderedValues,
  records: readonly MutationRecord[],
): void {
  for (const record of records) {
    if (record.type !== 'attributes' || record.attributeName === null) continue;
    if (record.target instanceof Element)
      renderedValues.get(record.target)?.delete(record.attributeName);
  }
}

export function watchNestedFileRows(
  root: ShadowRoot,
  readStates: () => ReadonlyMap<string, NestedRowState>,
): { readonly refresh: () => void; readonly dispose: () => void } {
  const renderedValues: RenderedValues = new WeakMap();
  const observer = new MutationObserver((records) => {
    forgetRenderedValues(renderedValues, records);
    refresh();
  });
  function refresh() {
    forgetRenderedValues(renderedValues, observer.takeRecords());
    applyNestedFileRows(renderedValues, root, readStates());
    observer.takeRecords();
  }
  observer.observe(root, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-item-path', 'data-file-tree-sticky-row', ...STAMPED_ATTRIBUTES],
  });
  refresh();
  return { refresh, dispose: () => observer.disconnect() };
}
