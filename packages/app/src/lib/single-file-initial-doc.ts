import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { hashFromDocPath } from '@/lib/doc-hash';

interface SeedInitialDocHashOptions {
  readonly initialDoc: DocumentPath | null | undefined;
  readonly getHash: () => string;
  readonly setHash: (hash: string) => void;
}

export function seedInitialDocHash(opts: SeedInitialDocHashOptions): void {
  const { initialDoc } = opts;
  if (!initialDoc) return;
  const hash = opts.getHash();
  if (hash !== '' && hash !== '#' && hash !== '#/') return;
  opts.setHash(hashFromDocPath(initialDoc));
}
