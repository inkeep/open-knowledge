import type { InlineAssetMediaKind } from '@inkeep/openknowledge-core/constants/upload';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import {
  largeFileNavigationTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { hashFromAssetPath, hashFromDocPath, hashFromFolderPath } from '@/lib/doc-hash';

export const OK_SIDEBAR_DRAG_MIME = 'application/x-openknowledge-sidebar-item+json';

export type SidebarDragPayload =
  | { v: 2; kind: 'doc'; docName: string; path: DocumentPath; size: number | null }
  | { v: 2; kind: 'folder'; folderPath: string }
  | { v: 2; kind: 'asset'; assetPath: string; mediaKind: InlineAssetMediaKind | null };

export type ThisWindowSidebarDragPayload = SidebarDragPayload & {
  readonly __brand: 'ThisWindowSidebarDragPayload';
};

const INLINE_ASSET_MEDIA_KIND_VALUES = {
  image: true,
  video: true,
  audio: true,
  pdf: true,
  text: true,
  mermaid: true,
  excalidraw: true,
} satisfies Record<InlineAssetMediaKind, true>;

export function serializeSidebarDragPayload(payload: SidebarDragPayload): string {
  return JSON.stringify(payload);
}

let payloadWrittenInThisWindow: string | null = null;

export function writeSidebarDragPayload(
  dataTransfer: Pick<DataTransfer, 'setData'>,
  payload: SidebarDragPayload,
): void {
  const serialized = serializeSidebarDragPayload(payload);
  payloadWrittenInThisWindow = serialized;
  dataTransfer.setData(OK_SIDEBAR_DRAG_MIME, serialized);
}

export function forgetSidebarDragPayload(): void {
  payloadWrittenInThisWindow = null;
}

export function thisWindowSidebarDragPayload(): SidebarDragPayload | null {
  if (payloadWrittenInThisWindow === null) return null;
  return parseSerializedSidebarDragPayload(payloadWrittenInThisWindow);
}

export function parseThisWindowSidebarDragPayload(
  dataTransfer: Pick<DataTransfer, 'types' | 'getData'> | null | undefined,
): ThisWindowSidebarDragPayload | null {
  if (
    payloadWrittenInThisWindow === null ||
    dataTransfer?.getData(OK_SIDEBAR_DRAG_MIME) !== payloadWrittenInThisWindow
  ) {
    return null;
  }
  return parseSidebarDragPayload(dataTransfer) as ThisWindowSidebarDragPayload | null;
}

export function hasSidebarDragType(
  dataTransfer: Pick<DataTransfer, 'types'> | null | undefined,
): boolean {
  return dataTransfer ? Array.from(dataTransfer.types).includes(OK_SIDEBAR_DRAG_MIME) : false;
}

export function navigationForSidebarDragPayload(payload: SidebarDragPayload): {
  target: ResolvedNavigationTarget;
  hash: string;
} {
  if (payload.kind === 'folder') {
    return {
      target: { kind: 'folder', target: payload.folderPath, folderPath: payload.folderPath },
      hash: hashFromFolderPath(payload.folderPath),
    };
  }
  if (payload.kind === 'asset') {
    return {
      target: {
        kind: 'asset',
        target: payload.assetPath,
        assetPath: payload.assetPath,
        mediaKind: payload.mediaKind,
      },
      hash: hashFromAssetPath(payload.assetPath),
    };
  }
  return {
    target: largeFileNavigationTarget(payload.docName, payload.size) ?? {
      kind: 'doc',
      target: payload.docName,
      docName: payload.docName,
    },
    hash: hashFromDocPath(payload.path),
  };
}

export function parseSidebarDragPayload(
  dataTransfer: Pick<DataTransfer, 'types' | 'getData'> | null | undefined,
): SidebarDragPayload | null {
  if (!dataTransfer || !hasSidebarDragType(dataTransfer)) return null;

  const raw = dataTransfer.getData(OK_SIDEBAR_DRAG_MIME);
  if (!raw) return null;
  return parseSerializedSidebarDragPayload(raw);
}

function parseSerializedSidebarDragPayload(raw: string): SidebarDragPayload | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }

  if (!isRecord(parsed) || parsed.v !== 2 || typeof parsed.kind !== 'string') return null;

  if (parsed.kind === 'doc') {
    if (typeof parsed.docName !== 'string' || parsed.docName.length === 0) return null;
    const path = DocumentPathSchema.safeParse(parsed.path);
    if (!path.success) return null;
    const size = parsed.size;
    if (size !== null && typeof size !== 'number') return null;
    return { v: 2, kind: 'doc', docName: parsed.docName, path: path.data, size };
  }

  if (parsed.kind === 'folder') {
    if (typeof parsed.folderPath !== 'string') return null;
    return { v: 2, kind: 'folder', folderPath: parsed.folderPath };
  }

  if (parsed.kind === 'asset') {
    if (typeof parsed.assetPath !== 'string' || parsed.assetPath.length === 0) return null;
    const mediaKind = parsed.mediaKind;
    if (mediaKind !== null && !isInlineAssetMediaKind(mediaKind)) return null;
    return { v: 2, kind: 'asset', assetPath: parsed.assetPath, mediaKind };
  }

  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isInlineAssetMediaKind(value: unknown): value is InlineAssetMediaKind {
  return typeof value === 'string' && Object.hasOwn(INLINE_ASSET_MEDIA_KIND_VALUES, value);
}
