import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { Trans, useLingui } from '@lingui/react/macro';
import { Code, Workflow } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { LazyTextViewer } from '@/components/LazyTextViewer';
import { SegmentedRadioGroup, SegmentedRadioItem } from '@/components/ui/base-radio-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { MermaidView } from '@/editor/components/Mermaid';
import { FileViewerRegion } from './file-viewer-region';
import { useViewerText, type ViewerTextSource } from './use-viewer-text';
import { ViewerErrorPane, ViewerLoadingPane } from './ViewerStatusPane';
import { resolveViewerOpenFile } from './viewer-open-file';

type MermaidFileViewerProps = ViewerTextSource & {
  fileName: string;
  extension: string;
  toolbar?: ReactNode;
};

type Mode = 'diagram' | 'source';

export function MermaidFileViewer({
  fileName,
  extension,
  toolbar,
  ...source
}: MermaidFileViewerProps) {
  const { t } = useLingui();
  const [mode, setMode] = useState<Mode>('diagram');
  const fetchState = useViewerText(source);

  const extraAttrs = { 'data-mermaid-file-viewer-extension': extension };

  if (fetchState.status === 'loading') {
    return (
      <ViewerLoadingPane
        fileName={fileName}
        dataAttr="data-mermaid-file-viewer"
        extraAttrs={extraAttrs}
      />
    );
  }

  if (fetchState.status === 'error') {
    return (
      <ViewerErrorPane
        fileName={fileName}
        dataAttr="data-mermaid-file-viewer"
        extraAttrs={extraAttrs}
        message={fetchState.message}
        onRetry={fetchState.retry}
        openFile={resolveViewerOpenFile({
          assetPath: source.assetPath,
          fileName,
          extension,
          httpStatus: fetchState.httpStatus,
          refusal: fetchState.refusal,
        })}
      />
    );
  }

  const text = fetchState.content;

  return (
    <FileViewerRegion
      name={escapeNameForDisplay(fileName)}
      className="flex h-full min-h-0 flex-col bg-background"
      data-mermaid-file-viewer=""
      data-mermaid-file-viewer-state="loaded"
      data-mermaid-file-viewer-mode={mode}
      {...extraAttrs}
    >
      <div className="flex shrink-0 items-center justify-center border-b bg-background py-2">
        <SegmentedRadioGroup
          value={mode}
          onValueChange={(v) => setMode(v)}
          aria-label={t`Diagram view mode`}
          className="shrink-0 rounded-[10px] dark:bg-muted"
        >
          <Tooltip>
            <TooltipTrigger asChild>
              <SegmentedRadioItem
                value="diagram"
                aria-label={t`Show diagram`}
                className="size-7 px-0 pointer-coarse:size-10 dark:data-checked:bg-foreground/15"
              >
                <Workflow className="size-4" />
              </SegmentedRadioItem>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Diagram</Trans>
            </TooltipContent>
          </Tooltip>
          <Tooltip>
            <TooltipTrigger asChild>
              <SegmentedRadioItem
                value="source"
                aria-label={t`Show source`}
                className="size-7 px-0 pointer-coarse:size-10 dark:data-checked:bg-foreground/15"
              >
                <Code className="size-4" />
              </SegmentedRadioItem>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <Trans>Source</Trans>
            </TooltipContent>
          </Tooltip>
        </SegmentedRadioGroup>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden">
        {mode === 'diagram' ? (
          <div className="flex h-full min-h-0 flex-col">
            {toolbar}
            <div className="flex min-h-0 flex-1 flex-col p-3 [&_.mermaid-error-source]:hidden">
              <MermaidView chart={text} className="min-h-0 flex-1" />
            </div>
          </div>
        ) : (
          <LazyTextViewer {...source} fileName={fileName} extension={extension} toolbar={toolbar} />
        )}
      </div>
    </FileViewerRegion>
  );
}
