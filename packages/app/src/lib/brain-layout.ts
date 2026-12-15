import type { EmbeddedHost } from '@inkeep/openknowledge-core/constants/embedded-host';
import { getInitialDocPanelWidth } from './doc-panel-width-store';
import { resolveEditorSidebarFit } from './editor-sidebar-fit';
import { resolvePartition, type SidebarSide } from './sidebar-partition';
import { readPins, resolveEffectiveState } from './sidebar-pin-store';
import { documentPanelSide, type LogicalSide } from './sidebar-side-store';

export const DOCUMENT_MIN_WIDTH_PX = 300;

const FILE_SIDEBAR_DEFAULT_WIDTH = '18rem';
export const FILE_SIDEBAR_WIDTH_COOKIE = 'sidebar_width';
const FILE_SIDEBAR_WIDTH_PATTERN = /^\d+(?:\.\d+)?(?:rem|px)$/;

export function readFileSidebarWidth(): string {
  const saved = document.cookie
    .split('; ')
    .find((row) => row.startsWith(`${FILE_SIDEBAR_WIDTH_COOKIE}=`))
    ?.split('=')[1];
  if (!saved) return FILE_SIDEBAR_DEFAULT_WIDTH;
  let decoded: string;
  try {
    decoded = decodeURIComponent(saved);
  } catch {
    return FILE_SIDEBAR_DEFAULT_WIDTH;
  }
  return FILE_SIDEBAR_WIDTH_PATTERN.test(decoded) ? decoded : FILE_SIDEBAR_DEFAULT_WIDTH;
}

export function fileSidebarWidthPx(width: string): number {
  const value = Number.parseFloat(width);
  return width.endsWith('rem')
    ? value * Number.parseFloat(getComputedStyle(document.documentElement).fontSize)
    : value;
}

export function readSidePanelOpen(
  side: SidebarSide,
  embeddedHost: EmbeddedHost,
  viewportWidth: number,
): boolean {
  const partition = resolvePartition(embeddedHost, viewportWidth, side);
  return resolveEffectiveState(side, partition, readPins()) === 'open';
}

export interface SavedBrainLayout {
  readonly filesWidth: string;
  readonly filesWidthPx: number;
  readonly filesOpen: boolean;
  readonly documentWidthPx: number;
  readonly documentOpen: boolean;
}

export function readSavedBrainLayout(
  embeddedHost: EmbeddedHost,
  viewportWidth: number,
): SavedBrainLayout {
  const filesWidth = readFileSidebarWidth();
  return {
    filesWidth,
    filesWidthPx: fileSidebarWidthPx(filesWidth),
    filesOpen: readSidePanelOpen('left', embeddedHost, viewportWidth),
    documentWidthPx: getInitialDocPanelWidth(),
    documentOpen: readSidePanelOpen('right', embeddedHost, viewportWidth),
  };
}

export interface BrainLayoutInput {
  readonly cardWidthPx: number | null;
  readonly fileSidebarSide: LogicalSide;
  readonly documentExpected: boolean;
}

export interface BrainLayout {
  readonly files: {
    readonly docked: boolean;
    readonly side: LogicalSide;
    readonly width: string;
  };
  readonly document: {
    readonly docked: boolean;
    readonly side: LogicalSide;
    readonly widthPx: number;
  };
}

export function fitBrainLayout(
  saved: SavedBrainLayout,
  { cardWidthPx, fileSidebarSide, documentExpected }: BrainLayoutInput,
): BrainLayout {
  const fit = resolveEditorSidebarFit({
    widthPx: cardWidthPx,
    filesWidthPx: saved.filesWidthPx,
    informationWidthPx: documentExpected ? saved.documentWidthPx : null,
    documentMinimumPx: DOCUMENT_MIN_WIDTH_PX,
    filesOpen: saved.filesOpen,
    informationOpen: saved.documentOpen,
    preferred: null,
  });
  return {
    files: { docked: fit.filesDocked, side: fileSidebarSide, width: saved.filesWidth },
    document: {
      docked: fit.informationDocked,
      side: documentPanelSide(fileSidebarSide),
      widthPx: saved.documentWidthPx,
    },
  };
}
