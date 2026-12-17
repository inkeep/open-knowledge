import { isMermaidDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { Trans, useLingui } from '@lingui/react/macro';
import { type ReactNode, useId, useRef, useState } from 'react';
import { renderFilePath } from '@/components/entity-name';
import { useOptionalPageList } from '@/components/PageListContext';
import { Label } from '@/components/ui/base-label';
import { readDocumentContent } from '@/lib/document-content-client';
import { toast } from '@/lib/toast';
import { pathSuggestions, sortedPaths } from './path-suggestions.ts';
import { SuggestionInput } from './SuggestionInput.tsx';

async function readDiagram(documentPath: string): Promise<string | null> {
  try {
    return await readDocumentContent(documentPath, 'mermaid-file');
  } catch (err) {
    console.warn('[MermaidFilePicker] read failed:', documentPath, err);
    return null;
  }
}

export function MermaidFilePicker({ onText }: { onText: (text: string) => void }): ReactNode {
  const { t } = useLingui();
  const id = useId();
  const pageList = useOptionalPageList();
  const [copying, setCopying] = useState('');
  const latestCopy = useRef(0);

  const files = sortedPaths(pageList?.pages ?? [], isMermaidDocFile);
  if (files.length === 0) return null;

  const copyFrom = async (path: string) => {
    latestCopy.current += 1;
    const copy = latestCopy.current;
    setCopying(path);
    const text = await readDiagram(path);
    if (copy !== latestCopy.current) return;
    setCopying('');
    const documentPath = renderFilePath(path);
    if (text === null)
      toast.show({ title: <Trans>Couldn't read {documentPath}. Try again.</Trans>, tone: 'error' });
    else onText(text.trimEnd());
  };

  return (
    <div className="flex items-center gap-2">
      <Label htmlFor={id} className="shrink-0 text-xs text-muted-foreground">
        <Trans>Copy from a file</Trans>
      </Label>
      <div className="w-64 min-w-0">
        <SuggestionInput
          id={id}
          value={copying}
          onChange={copyFrom}
          suggestionsFor={(query) => pathSuggestions(files, query)}
          acceptsText={() => false}
          listLabel={t`Mermaid file suggestions`}
          emptyMessageFor={() => t`No matching files.`}
          placeholder={t`Pick a Mermaid file`}
          className="h-7 text-sm"
        />
      </div>
    </div>
  );
}
