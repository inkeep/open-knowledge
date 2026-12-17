import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { useEffect, useState } from 'react';
import { listDocumentHeadings } from '@/lib/document-versions-client';

export function useHeadings(
  documentPath: string,
  enabled: boolean,
  load: (documentPath: string) => Promise<HeadingEntry[]> = listDocumentHeadings,
): HeadingEntry[] | null {
  const [headings, setHeadings] = useState<HeadingEntry[] | null>(null);

  useEffect(() => {
    if (!enabled || !documentPath) {
      setHeadings(null);
      return;
    }

    let cancelled = false;
    setHeadings(null);

    void load(documentPath)
      .then((next) => {
        if (!cancelled) {
          setHeadings(next);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHeadings([]);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [documentPath, enabled, load]);

  return headings;
}
