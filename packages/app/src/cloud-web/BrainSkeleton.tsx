import { detectEmbeddedHostFromBrowser } from '@inkeep/openknowledge-core/constants/embedded-host';
import { parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { type CSSProperties, useLayoutEffect, useRef, useState } from 'react';
import { Skeleton } from '@/components/ui/skeleton';
import { savedSessionOpensDocument } from '@/editor/editor-tabs';
import { routeInBrain } from '@/lib/app-route';
import { fitBrainLayout, readSavedBrainLayout } from '@/lib/brain-layout';
import { readRouteBrain } from '@/lib/offline-routes';
import { useFileSidebarSide } from '@/lib/sidebar-side-store';
import { shownBrainStorageScope, thisPageCloudServer } from '@/lib/storage-scope';
import { cn } from '@/lib/utils';
import { SHELL_PAGE_CARD_CLASS, ShellPageFrame } from './ShellPage';
import { usePresentedRoute } from './use-shell-location';

const FILE_ROW_WIDTHS = ['w-2/3', 'w-1/2', 'w-3/4', 'w-2/5', 'w-3/5', 'w-1/2'] as const;
const EDITOR_LINE_WIDTHS = ['w-full', 'w-11/12', 'w-full', 'w-4/5', 'w-full', 'w-2/3'] as const;
const DOCUMENT_ROW_WIDTHS = ['w-1/2', 'w-3/4', 'w-2/3'] as const;
export const SKELETON_DELAYED_FADE_CLASS =
  'animate-in fade-in-0 fill-mode-backwards delay-300 duration-200 ease-out motion-reduce:duration-0';

function routeOpensDocument(hash: string): boolean {
  const route = parseDocRoute(hash);
  return (
    route?.kind === 'doc' ||
    route?.kind === 'artifact' ||
    route?.kind === 'folder' ||
    (route?.kind === 'skills' && route.documentPath !== undefined)
  );
}

function brainOpensDocument(brainPath: string | null): boolean {
  if (routeOpensDocument(routeInBrain(brainPath))) return true;
  if (brainPath === null || window.okDesktop?.config?.cloudServer === null) return false;
  const brain = readRouteBrain(brainPath, thisPageCloudServer());
  if (brain === null) return false;
  return savedSessionOpensDocument(shownBrainStorageScope({ kind: 'cloud', brain }));
}

function SkeletonRows({ widths, delayed }: { widths: readonly string[]; delayed: boolean }) {
  return (
    <div className={cn('flex w-full flex-col gap-3 p-3', delayed && SKELETON_DELAYED_FADE_CLASS)}>
      {widths.map((width, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: placeholder rows have no identity
        <div key={index} className={width}>
          <Skeleton className="h-4" />
        </div>
      ))}
    </div>
  );
}

export function BrainLayoutSkeleton({
  brainPath,
  delayed = true,
}: {
  brainPath: string | null;
  delayed?: boolean;
}) {
  const [saved] = useState(() =>
    readSavedBrainLayout(detectEmbeddedHostFromBrowser(), window.innerWidth),
  );
  const [documentExpected] = useState(() => brainOpensDocument(brainPath));
  const fileSidebarSide = useFileSidebarSide();
  const card = useRef<HTMLDivElement>(null);
  const [cardWidthPx, setCardWidthPx] = useState<number | null>(null);
  useLayoutEffect(() => {
    const element = card.current;
    if (element === null) return;
    const measure = () => setCardWidthPx(element.getBoundingClientRect().width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const { files, document: documentPanel } = fitBrainLayout(saved, {
    cardWidthPx,
    fileSidebarSide,
    documentExpected,
  });
  const filesRegion = files.docked ? (
    <div
      style={{ '--brain-panel-width': files.width } as CSSProperties}
      className={cn(
        'flex w-(--brain-panel-width) shrink-0 border-sidebar-border bg-sidebar',
        files.side === 'start' ? 'border-e' : 'border-s',
      )}
    >
      <SkeletonRows widths={FILE_ROW_WIDTHS} delayed={delayed} />
    </div>
  ) : null;
  const documentRegion = documentPanel.docked ? (
    <>
      {documentPanel.side === 'end' ? <div className="w-px shrink-0 bg-border" /> : null}
      <div
        style={{ '--brain-panel-width': `${documentPanel.widthPx}px` } as CSSProperties}
        className="flex w-(--brain-panel-width) shrink-0 bg-sidebar"
      >
        <SkeletonRows widths={DOCUMENT_ROW_WIDTHS} delayed={delayed} />
      </div>
      {documentPanel.side === 'start' ? <div className="w-px shrink-0 bg-border" /> : null}
    </>
  ) : null;
  return (
    <ShellPageFrame aria-hidden="true" data-slot="project-skeleton">
      <div ref={card} className={cn(SHELL_PAGE_CARD_CLASS, 'flex-row')}>
        {files.side === 'start' ? filesRegion : null}
        {documentPanel.side === 'start' ? documentRegion : null}
        <div
          className={cn(
            'flex min-w-0 flex-1 flex-col gap-3 p-8',
            delayed && SKELETON_DELAYED_FADE_CLASS,
          )}
        >
          <Skeleton className="mb-3 h-7 w-1/3" />
          {EDITOR_LINE_WIDTHS.map((width, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: placeholder lines have no identity
            <div key={index} className={width}>
              <Skeleton className="h-4" />
            </div>
          ))}
        </div>
        {documentPanel.side === 'end' ? documentRegion : null}
        {files.side === 'end' ? filesRegion : null}
      </div>
    </ShellPageFrame>
  );
}

export function BrainSkeleton({ delayed = true }: { delayed?: boolean }) {
  const { brainPath } = usePresentedRoute();
  return <BrainLayoutSkeleton key={brainPath} brainPath={brainPath} delayed={delayed} />;
}
