import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { useEffect, useState } from 'react';
import { listDocumentHeadings } from '@/lib/document-versions-client';

export function useHeadings(
  docName: string,
  enabled: boolean,
  load: (docName: string) => Promise<HeadingEntry[]> = listDocumentHeadings,
): HeadingEntry[] | null {
  const [headings, setHeadings] = useState<HeadingEntry[] | null>(null);

  useEffect(() => {
    if (!enabled || !docName) {
      setHeadings(null);
      return;
    }

    let cancelled = false;
    setHeadings(null);

    void load(docName)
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
  }, [docName, enabled, load]);

  return headings;
}
