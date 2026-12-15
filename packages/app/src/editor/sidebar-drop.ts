import { listedDocumentEditorKind } from '@/components/document-editor-kind';
import { pushHashWithoutNavigation } from '@/lib/doc-hash';
import {
  navigationForSidebarDragPayload,
  type SidebarDragPayload,
  type ThisWindowSidebarDragPayload,
  thisWindowSidebarDragPayload,
} from '@/lib/sidebar-drag';
import type { TabOpenDisposition } from './editor-panes';
import type { ExistingPathReference } from './image-upload/existing-path-content';

export const SIDEBAR_DROP_INSERT_ATTRIBUTE = 'data-sidebar-drop-insert';

export type SidebarOpenTarget = (
  target: ReturnType<typeof navigationForSidebarDragPayload>['target'],
  options: { disposition: TabOpenDisposition; consumeActiveNewTab: boolean },
) => void;

export function openSidebarDropPayload(
  payload: SidebarDragPayload,
  openTarget: SidebarOpenTarget,
  consumeActiveNewTab: boolean,
): void {
  const navigation = navigationForSidebarDragPayload(payload);
  openTarget(navigation.target, { disposition: 'permanent', consumeActiveNewTab });
  pushHashWithoutNavigation(navigation.hash, 'permanent');
}

const LINE_ENDING = /[\r\n]/;

export function canInsertThisWindowSidebarDrag(): boolean {
  const payload = thisWindowSidebarDragPayload();
  return payload !== null && existingPathReference(payload) !== null;
}

export function sidebarDropReference(
  payload: ThisWindowSidebarDragPayload,
): ExistingPathReference | null {
  return existingPathReference(payload);
}

function existingPathReference(payload: SidebarDragPayload): ExistingPathReference | null {
  switch (payload.kind) {
    case 'doc':
      if (LINE_ENDING.test(payload.docName)) return null;
      return listedDocumentEditorKind(payload.docName) === 'markdown'
        ? { kind: 'page', docName: payload.docName }
        : { kind: 'file', path: payload.docName };
    case 'asset':
      return LINE_ENDING.test(payload.assetPath) ? null : { kind: 'file', path: payload.assetPath };
    case 'folder':
      return null;
  }
}
