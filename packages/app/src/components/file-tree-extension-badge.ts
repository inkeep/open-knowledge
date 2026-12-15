import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { getFileExtension } from '@/components/file-tree-rename-validation';

export const OK_EXT_BADGE_ATTR = 'data-ok-ext-badge';
export const OK_EXT_ROW_ATTR = 'data-ok-ext-row';
export const OK_FULLNAME_ROW_ATTR = 'data-ok-fullname-row';

// UPSTREAM(@pierre/trees@1.0.0-beta.4): a row name splits at its last dot only when at most this many characters follow it, else at its center; splitExtension is not exported, so keep this equal to it
const PIERRE_MAX_EXTENSION_LENGTH = 10;

export const FILE_TREE_EXT_BADGE_CSS = `
  [data-item-selected='true'] [data-icon-token='markdown'] {
    color: var(--trees-selected-fg);
  }
  [data-type='item'][${OK_EXT_ROW_ATTR}] [data-truncate-segment-priority]:last-child {
    display: none;
  }
  [data-type='item'][${OK_FULLNAME_ROW_ATTR}] [data-truncate-segment-priority]:last-child {
    display: none;
  }
  [${OK_EXT_BADGE_ATTR}] {
    display: inline-block;
    margin-left: 0.375rem;
    margin-right: 0.25rem;
    align-self: center;
    font-size: 0.75rem;
    text-transform: uppercase;
    flex-shrink: 0;
    pointer-events: none;
    user-select: none;
    color: var(--muted-foreground);
  }
  [data-type='item']:is(:hover, [data-item-context-hover='true']) [${OK_EXT_BADGE_ATTR}] {
    color: var(--sidebar-hover-muted-foreground);
  }
  [data-type='item'][data-item-selected='true'] [${OK_EXT_BADGE_ATTR}] {
    color: var(--sidebar-selected-muted-foreground);
  }
`;

export function applyExtensionBadges(
  root: ParentNode,
  fileMarker?: { paths: ReadonlySet<string>; label: string },
): void {
  const rows = root.querySelectorAll<HTMLElement>('[data-type="item"][data-item-path]');
  for (const row of rows) {
    const treePath = row.dataset.itemPath;
    if (!treePath) {
      clearExtensionRow(row);
      continue;
    }
    const displayedName = escapeNameForDisplay(leafName(treePath));
    if (treePath.endsWith('/')) {
      applyFullNameEndTruncation(row, displayedName);
      continue;
    }
    const ext = getFileExtension(displayedName);
    if (!ext) {
      clearExtensionRow(row, fileMarker?.paths.has(treePath) ? fileMarker.label : undefined);
      continue;
    }
    if (ext.length - 1 > PIERRE_MAX_EXTENSION_LENGTH) {
      applyFullNameEndTruncation(row, displayedName);
      continue;
    }

    const basenameSeg = resolveBasenameSegment(row);
    if (!basenameSeg) {
      clearExtensionRow(row);
      continue;
    }

    row.setAttribute(OK_EXT_ROW_ATTR, '');
    row.removeAttribute(OK_FULLNAME_ROW_ATTR);
    trimTrailingDotInBasenameSegment(basenameSeg);

    const isMarkdown = ext.toLowerCase() === '.md';
    if (isMarkdown) {
      removeStaleBadge(row);
      continue;
    }
    upsertBadge(row, ext.slice(1).toUpperCase());
  }
}

function removeStaleBadge(row: HTMLElement): void {
  const badge = row.querySelector<HTMLElement>(`[${OK_EXT_BADGE_ATTR}]`);
  if (badge) badge.remove();
}

function clearExtensionRow(row: HTMLElement, fileLabel?: string): void {
  row.removeAttribute(OK_EXT_ROW_ATTR);
  row.removeAttribute(OK_FULLNAME_ROW_ATTR);
  if (fileLabel === undefined) removeStaleBadge(row);
  else upsertBadge(row, fileLabel);
}

function resolveBasenameSegment(row: HTMLElement): HTMLElement | null {
  const truncateGroup = row.querySelector<HTMLElement>('[data-truncate-group-container="middle"]');
  if (!truncateGroup) return null;
  const segments = truncateGroup.querySelectorAll<HTMLElement>('[data-truncate-segment-priority]');
  if (segments.length < 2) return null;
  return segments[0] ?? null;
}

export function applyFullNameEndTruncation(row: HTMLElement, name: string): void {
  row.removeAttribute(OK_EXT_ROW_ATTR);
  removeStaleBadge(row);

  const basenameSeg = resolveBasenameSegment(row);
  if (!basenameSeg || !name) {
    row.removeAttribute(OK_FULLNAME_ROW_ATTR);
    return;
  }

  setSegmentText(basenameSeg, name);
  row.setAttribute(OK_FULLNAME_ROW_ATTR, '');
}

function leafName(treePath: string): string {
  const trimmed = treePath.replace(/\/+$/, '');
  const slash = trimmed.lastIndexOf('/');
  return slash >= 0 ? trimmed.slice(slash + 1) : trimmed;
}

function mapSegmentTextNodes(segment: HTMLElement, transform: (current: string) => string): void {
  const contentDivs = segment.querySelectorAll<HTMLElement>('[data-truncate-content]');
  for (const contentDiv of contentDivs) {
    const firstChild = contentDiv.firstChild;
    if (!firstChild || firstChild.nodeType !== Node.TEXT_NODE) continue;
    const current = firstChild.textContent ?? '';
    const next = transform(current);
    if (next !== current) firstChild.textContent = next;
  }
}

function setSegmentText(segment: HTMLElement, text: string): void {
  mapSegmentTextNodes(segment, () => text);
}

function trimTrailingDotInBasenameSegment(basenameSeg: HTMLElement): void {
  mapSegmentTextNodes(basenameSeg, (current) => current.replace(/\.+$/, ''));
}

function upsertBadge(row: HTMLElement, label: string): void {
  let badge = row.querySelector<HTMLSpanElement>(`[${OK_EXT_BADGE_ATTR}]`);
  if (!badge) {
    badge = row.ownerDocument.createElement('span');
    badge.setAttribute(OK_EXT_BADGE_ATTR, '');
    badge.setAttribute('aria-hidden', 'true');
    const actionSection = row.querySelector('[data-item-section="action"]');
    if (actionSection) {
      actionSection.before(badge);
    } else {
      row.appendChild(badge);
    }
  }
  if (badge.textContent !== label) {
    badge.textContent = label;
  }
}
