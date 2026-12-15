import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { pageExtensionOf } from './listed-entry';

const NAMELESS_DOWNLOAD = 'recovered';

function saveBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = stripNameForDownload(fileName) || NAMELESS_DOWNLOAD;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function leafOf(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

export function downloadMarkdown(path: string, markdown: string, suffix = 'unsaved'): void {
  const leaf = leafOf(path);
  const extension = pageExtensionOf(leaf);
  saveBlob(
    new Blob([markdown], { type: 'text/markdown;charset=utf-8' }),
    // oxlint-disable-next-line ok/no-document-name-guess -- names a downloaded Markdown copy on the person's disk, not a document
    `${leaf.slice(0, leaf.length - extension.length)}-${suffix}${extension || '.md'}`,
  );
}

export function downloadRecoveredFile(filePath: string, text: string, suffix: string): void {
  const leaf = leafOf(filePath);
  const dot = leaf.lastIndexOf('.');
  saveBlob(
    new Blob([text], { type: 'text/plain;charset=utf-8' }),
    dot > 0 ? `${leaf.slice(0, dot)}-${suffix}${leaf.slice(dot)}` : `${leaf}-${suffix}`,
  );
}
