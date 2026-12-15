import { type ComponentProps, type ReactNode, useLayoutEffect, useState } from 'react';
import { LoadingImage } from '@/components/ui/loading-image';
import { readOfflineMediaSource } from '@/lib/offline-assets';

export function SavedImage({
  href,
  whileShown,
  unavailable,
  imageProps,
}: {
  href: string;
  whileShown: AbortSignal;
  unavailable: ReactNode;
  imageProps: ComponentProps<typeof LoadingImage>;
}) {
  const [src, setSrc] = useState<string | null>();
  useLayoutEffect(() => {
    const read = new AbortController();
    const signal = AbortSignal.any([read.signal, whileShown]);
    void readOfflineMediaSource(href, signal).then((url) => {
      if (!signal.aborted) setSrc(url);
    });
    return () => read.abort();
  }, [href, whileShown]);
  if (src === null) return unavailable;
  return (
    <LoadingImage
      {...imageProps}
      src={src}
      awaitingSource={src === undefined}
      onUndisplayable={() => setSrc(null)}
    />
  );
}
