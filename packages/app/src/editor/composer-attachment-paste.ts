import type { ClipboardEvent } from 'react';
import { collectAllFiles, collectImageFiles } from '@/lib/acp/image-attachment';

export function consumeComposerFilePaste(event: ClipboardEvent<HTMLElement>): File[] {
  const desktop = window.okDesktop !== undefined;
  const files = desktop
    ? collectAllFiles(event.clipboardData)
    : collectImageFiles(event.clipboardData);
  if (files.length === 0) return files;
  event.preventDefault();
  if (desktop) event.stopPropagation();
  return files;
}
