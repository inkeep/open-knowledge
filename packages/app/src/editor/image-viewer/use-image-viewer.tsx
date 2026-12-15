import { useLingui } from '@lingui/react/macro';
import { Maximize2 } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button } from '@/components/ui/base-button';
import { ImageViewer } from './ImageViewer';
import { collectPageImages, type PageImages, type PageIntent, pageFrom } from './page-images';

interface ViewerState extends PageImages {
  readonly open: boolean;
  readonly session: number;
}

interface ImageViewerHandle {
  readonly openFrom: (image: HTMLImageElement) => void;
  readonly viewer: ReactNode;
}

export function useImageViewer(): ImageViewerHandle {
  const [state, setState] = useState<ViewerState | null>(null);
  const openFrom = (image: HTMLImageElement) => {
    const pages = collectPageImages(image);
    setState((shown) => ({ ...pages, open: true, session: (shown?.session ?? 0) + 1 }));
  };
  const page = (intent: PageIntent): boolean => {
    if (state === null) return false;
    const next = pageFrom(state, intent);
    if (next.images[next.index]?.element === state.images[state.index]?.element) return false;
    setState((shown) => (shown === null ? null : { ...shown, ...next }));
    return true;
  };
  const viewer =
    state === null ? null : (
      <ImageViewer
        key={state.session}
        images={state.images}
        index={state.index}
        open={state.open}
        onPage={page}
        onOpenChange={(open) => setState((shown) => (shown === null ? null : { ...shown, open }))}
        onClosed={() => setState((shown) => (shown?.open === false ? null : shown))}
      />
    );
  return { openFrom, viewer };
}

export function ExpandImageButton({
  alt,
  onExpand,
}: {
  readonly alt: string;
  readonly onExpand: (image: HTMLImageElement) => void;
}) {
  const { t } = useLingui();
  const label = alt ? t`Expand image: ${alt}` : t`Expand image`;
  return (
    <Button
      variant="outline"
      size="icon-sm"
      aria-label={label}
      data-image-viewer-expand=""
      onClick={(event) => {
        const image = event.currentTarget.parentElement?.querySelector('img');
        if (image) onExpand(image);
      }}
      className="absolute top-2 right-2 rounded-full bg-popover text-popover-foreground shadow-md [clip-path:inset(50%)] focus-visible:[clip-path:none]"
    >
      <Maximize2 />
    </Button>
  );
}
