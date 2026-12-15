import { useLingui } from '@lingui/react/macro';
import { type ComponentProps, Suspense } from 'react';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { ChunkFailureFallback, useChunkLoadFailureCopy } from './ChunkFailureFallback';
import { ViewerErrorPane, ViewerLoadingPane } from './ViewerStatusPane';

const TextViewer = lazyWithPreload(async () => ({
  default: (await import('./TextViewer')).TextViewer,
}));

const DATA_ATTR = 'data-text-viewer';

function TextViewerLoadFailure({ fileName, extension }: { fileName: string; extension: string }) {
  const { t } = useLingui();
  const { title, hint } = useChunkLoadFailureCopy();
  return (
    <ViewerErrorPane
      fileName={fileName}
      dataAttr={DATA_ATTR}
      extraAttrs={{ 'data-text-viewer-extension': extension }}
      title={title}
      message={hint}
      onRetry={() => window.location.reload()}
      retryLabel={t`Reload`}
    />
  );
}

export function LazyTextViewer(props: ComponentProps<typeof TextViewer>) {
  return (
    <ChunkFailureFallback
      fallback={<TextViewerLoadFailure fileName={props.fileName} extension={props.extension} />}
    >
      <Suspense
        fallback={
          <ViewerLoadingPane
            fileName={props.fileName}
            dataAttr={DATA_ATTR}
            extraAttrs={{ 'data-text-viewer-extension': props.extension }}
          />
        }
      >
        <TextViewer {...props} />
      </Suspense>
    </ChunkFailureFallback>
  );
}
