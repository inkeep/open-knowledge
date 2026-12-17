import type { HocuspocusProvider } from '@hocuspocus/provider';
import { parseManagedArtifactName } from '@inkeep/openknowledge-core/constants/cc1';
import { type ReactNode, useRef } from 'react';
import { LazyOverlay } from '@/components/LazySurface';
import { usePageActionPopup } from '@/components/page-action-interaction';
import { visibleToolbarTrigger } from '@/components/toolbar-focus-context';
import { isCloudHost } from '@/lib/brain-capabilities';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { PublishedDot, ShareControl } from './ShareControl';
import { useShareDocument } from './use-share-document';

const ShareDialog = lazyWithPreload(() =>
  import('./ShareDialog').then((m) => ({ default: m.ShareDialog })),
);

function preloadShareDialog(): void {
  void ShareDialog.preload();
}

export interface PageSharingActions {
  inline: ReactNode;
  menu?: ReactNode;
  publishedDot?: ReactNode;
}

export function DocumentShare({
  documentPath,
  provider,
  labelled = true,
  children,
}: {
  documentPath: string;
  provider: HocuspocusProvider;
  labelled?: boolean;
  children?: (actions: PageSharingActions) => ReactNode;
}) {
  const shown = isCloudHost() && parseManagedArtifactName(documentPath) === null;
  const model = useShareDocument(shown ? documentPath : null, provider);
  usePageActionPopup(model.open);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const control = (menu: boolean) => (
    <ShareControl
      model={model}
      triggerRef={triggerRef}
      labelled={labelled}
      onIntent={preloadShareDialog}
      menu={menu}
    />
  );
  const indicator = model.mode === 'share' ? model.publish.indicator : null;
  return (
    <>
      {children
        ? children({
            inline: control(false),
            menu: control(true),
            publishedDot: indicator && <PublishedDot indicator={indicator} />,
          })
        : control(false)}
      <LazyOverlay open={model.open} onDismiss={() => model.setOpen(false)}>
        <ShareDialog
          model={model}
          returnFocus={() => {
            const trigger = triggerRef.current;
            const group = trigger?.closest('[data-document-page-actions]');
            return group ? visibleToolbarTrigger(group, 'share') : trigger;
          }}
        />
      </LazyOverlay>
    </>
  );
}
