import { sayFileDidNotOpen } from '@/components/file-tree-local-only';
import { openExternalUrl } from '@/lib/external-link';
import { openShownBrainFile } from '@/lib/own-link-hand-off';

export function openWebNode(url: string, newWindow: boolean): void {
  if (openShownBrainFile(url, sayFileDidNotOpen)) return;
  openExternalUrl(url, newWindow ? { newWindow } : {});
}
