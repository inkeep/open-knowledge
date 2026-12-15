import { ProblemDetailsSchema } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { i18n } from '@lingui/core';
import { uploadProblemMessage } from '@/editor/image-upload/upload-failure';
import { fileStatusMark } from '@/lib/file-status';
import { fileStatusCopy, isReportableFileStatus } from './file-status-copy';
import fileStatusDotCss from './file-status-dot.css?inline';
import { OFFLINE_UNAVAILABLE_DECORATION_ICON_ID } from './file-tree-icon-sprite';
import { FILE_TREE_DESCRIPTION_OWNER_ATTR } from './file-tree-local-only';
import { OFFLINE_UNAVAILABLE_ROW_ATTR } from './file-tree-offline';
import type { FileRowStatus } from './file-tree-status';

const OK_UPLOAD_STATE_ROW_ATTR = 'data-ok-upload-state';

const ASSET_UPLOADING_PROBLEM_TYPE = 'urn:openknowledge:error:asset-uploading';

export const FILE_TREE_UPLOAD_STATE_CSS = `
  [data-type='item'][${OK_UPLOAD_STATE_ROW_ATTR}] [data-item-section='content'] {
    color: var(--muted-foreground);
  }
  ${fileStatusDotCss}
  [data-item-section='action'] { order: 3; }
  [data-item-section='decoration']:has(svg) { order: 1; flex: 0 0 24px; justify-content: center; }
  [data-type='item']:has([data-item-section='decoration'] svg) > [data-item-section='content'] { flex-grow: 1; }
  [data-ok-status-mark] {
    display: grid;
    order: 2;
    place-items: center;
    align-self: stretch;
    flex: 0 0 24px;
    color: var(--muted-foreground);
  }
  [data-item-context-hover='true'] [data-ok-status-mark] { color: var(--sidebar-hover-muted-foreground); }
  [data-item-selected='true'] [data-ok-status-mark] { color: var(--sidebar-selected-muted-foreground); }
  [data-ok-status-mark='offline'] svg { width: 14px; height: 14px; }
  [data-ok-status-mark='spinner'] > span {
    box-sizing: border-box;
    width: 12px;
    height: 12px;
    border: 1.5px solid currentColor;
    border-inline-end-color: transparent;
    border-radius: 50%;
  }
  @media (prefers-reduced-motion: no-preference) {
    [data-ok-status-mark='spinner'] > span { animation: ok-file-spin 750ms linear infinite; }
  }
  [aria-busy='true'] [data-ok-status-mark='spinner'] { animation: ok-file-busy-appear 0s linear 150ms backwards; }
  @keyframes ok-file-busy-appear { from { opacity: 0; } to { opacity: 1; } }
  @keyframes ok-file-spin { to { transform: rotate(360deg); } }
`;

export function applyUploadStateIndicators(
  root: ParentNode,
  states: ReadonlyMap<string, FileRowStatus>,
  limits: UploadLimits | undefined,
): void {
  const rows = root.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]');
  for (const row of rows) {
    const treePath = row.dataset.itemPath;
    if (treePath === undefined) continue;
    const key =
      row.dataset.itemType === 'folder' && !treePath.endsWith('/') ? `${treePath}/` : treePath;
    const state = states.get(key);
    const busy = state?.states.some((fact) => fact.kind === 'busy');
    if (busy) row.setAttribute('aria-busy', 'true');
    else row.removeAttribute('aria-busy');
    const reportable = state?.states.filter(isReportableFileStatus) ?? [];
    const first = reportable[0];
    row.toggleAttribute(OFFLINE_UNAVAILABLE_ROW_ATTR, first?.kind === 'not-saved');
    const copies = reportable.map((fact) => fileStatusCopy(fact, limits));
    const description = copies.flatMap((copy) => (copy.sentence ? [copy.sentence] : [])).join(' ');
    if (description) {
      row.setAttribute('aria-description', description);
      row.setAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR, 'file-status');
    } else if (row.getAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR) === 'file-status') {
      row.removeAttribute('aria-description');
      row.removeAttribute(FILE_TREE_DESCRIPTION_OWNER_ATTR);
    }
    const markKind = busy ? 'busy' : first?.kind;
    if (!state || !markKind) {
      clearUploadStateIndicator(row);
      continue;
    }
    const displayedName = escapeNameForDisplay(state.fileName);
    const titles = copies.map((copy) => i18n._({ ...copy.title, values: { name: displayedName } }));
    const rowName = [displayedName, ...titles].join(', ');
    const upload = first?.kind === 'not-saved' ? undefined : first;
    if (upload) row.setAttribute(OK_UPLOAD_STATE_ROW_ATTR, upload.kind);
    else row.removeAttribute(OK_UPLOAD_STATE_ROW_ATTR);
    upsertStatusMark(row, first && rowName, fileStatusMark(markKind));
  }
}

function clearUploadStateIndicator(row: HTMLElement): void {
  if (row.hasAttribute(OK_UPLOAD_STATE_ROW_ATTR)) row.removeAttribute(OK_UPLOAD_STATE_ROW_ATTR);
  const slot = row.querySelector('[data-ok-status-mark]');
  if (!slot) return;
  if (row.getAttribute('aria-labelledby') === slot.id) row.removeAttribute('aria-labelledby');
  slot.remove();
}

function upsertStatusMark(
  row: HTMLElement,
  rowName: string | undefined,
  kind: ReturnType<typeof fileStatusMark>,
): void {
  let slot = row.querySelector<HTMLElement>('[data-ok-status-mark]');
  if (!slot) {
    slot = row.ownerDocument.createElement('span');
    slot.id = `ok-file-status-${randomUUID()}`;
    slot.setAttribute('role', 'img');
    slot.setAttribute('aria-hidden', 'true');
    row.append(slot);
  }
  if (slot.dataset.okStatusMark !== kind) {
    slot.dataset.okStatusMark = kind;
    slot.replaceChildren();
    if (kind === 'offline') {
      const svg = row.ownerDocument.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = row.ownerDocument.createElementNS(svg.namespaceURI, 'use');
      use.setAttribute('href', `#${OFFLINE_UNAVAILABLE_DECORATION_ICON_ID}`);
      svg.append(use);
      slot.append(svg);
    } else {
      slot.append(row.ownerDocument.createElement('span'));
    }
  }
  if (rowName) {
    slot.setAttribute('aria-label', rowName);
    row.setAttribute('aria-labelledby', slot.id);
  } else {
    slot.removeAttribute('aria-label');
    if (row.getAttribute('aria-labelledby') === slot.id) row.removeAttribute('aria-labelledby');
  }
}

export function assetUploadingRefusalMessage(body: unknown): string | undefined {
  const problem = ProblemDetailsSchema.safeParse(body);
  if (!problem.success || problem.data.type !== ASSET_UPLOADING_PROBLEM_TYPE) return undefined;
  return uploadProblemMessage(problem.data);
}
