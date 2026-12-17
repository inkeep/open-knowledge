import { useEffect, useState } from 'react';
import { useOptionalPageList } from '../../components/PageListContext';
import {
  deriveContentFields,
  deriveFolderPath,
  type InternalDocContentFields,
  type InternalDocPreview,
  loadBacklinkCount,
  loadDocContent,
} from './internal-doc-preview.ts';

interface UseInternalDocPreviewParams {
  documentPath: string | null;
  anchor: string | null;
  enabled: boolean;
}

export function useInternalDocPreview({
  documentPath,
  anchor,
  enabled,
}: UseInternalDocPreviewParams): InternalDocPreview | null {
  const pageList = useOptionalPageList();
  const [contentEntry, setContentEntry] = useState<{
    documentPath: string;
    anchor: string | null;
    fields: InternalDocContentFields;
  } | null>(null);
  const [backlinkEntry, setBacklinkEntry] = useState<{
    documentPath: string;
    count: number;
  } | null>(null);

  useEffect(() => {
    if (!enabled || !documentPath) return;

    let cancelled = false;
    void loadDocContent(documentPath).then((content) => {
      if (cancelled || content === null) return;
      setContentEntry({ documentPath, anchor, fields: deriveContentFields(content, anchor) });
    });
    void loadBacklinkCount(documentPath).then((count) => {
      if (cancelled || count === null) return;
      setBacklinkEntry({ documentPath, count });
    });
    return () => {
      cancelled = true;
    };
  }, [documentPath, anchor, enabled]);

  if (!enabled || !documentPath) return null;

  const contentFields =
    contentEntry !== null &&
    contentEntry.documentPath === documentPath &&
    contentEntry.anchor === anchor
      ? contentEntry.fields
      : null;
  const backlinkCount =
    backlinkEntry !== null && backlinkEntry.documentPath === documentPath
      ? backlinkEntry.count
      : null;

  return {
    documentPath,
    title: pageList?.pageTitles.get(documentPath) ?? documentPath,
    folderPath: deriveFolderPath(documentPath),
    lastEditedAt: pageList?.pageMeta.get(documentPath)?.modified ?? null,
    tags: contentFields?.tags,
    excerpt: contentFields?.excerpt,
    backlinkCount: backlinkCount ?? undefined,
  };
}
