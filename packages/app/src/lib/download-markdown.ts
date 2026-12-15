import { stripNameForDownload } from '@inkeep/openknowledge-core/unsafe-name-characters';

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

export function downloadMarkdown(docName: string, markdown: string, suffix = 'unsaved'): void {
  saveBlob(
    new Blob([markdown], { type: 'text/markdown;charset=utf-8' }),
    `${docName.split('/').at(-1) ?? 'page'}-${suffix}.md`,
  );
}

export function downloadRecoveredFile(filePath: string, text: string, suffix: string): void {
  const leaf = filePath.split('/').at(-1) ?? 'file';
  const dot = leaf.lastIndexOf('.');
  saveBlob(
    new Blob([text], { type: 'text/plain;charset=utf-8' }),
    dot > 0 ? `${leaf.slice(0, dot)}-${suffix}${leaf.slice(dot)}` : `${leaf}-${suffix}`,
  );
}
