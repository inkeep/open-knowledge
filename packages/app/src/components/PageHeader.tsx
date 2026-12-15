import { useDocumentAccess } from '@/editor/document-access';
/**
 * Mount site: `EditorActivityPool`'s per-document column, BETWEEN `DocumentBoundary` and
 * `PropertyPanel`, so the cover/icon shares the Y.Doc lifecycle of the open document AND scrolls
 * with the editor body (precedent #activity-suspense-use-promise(warm-activity-cold-suspense) — keep all per-doc UI inside the boundary).
 */

import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  bindFrontmatterDoc,
  type FrontmatterBinding,
  type FrontmatterSnapshot,
  readFrontmatterSnapshot,
} from '@inkeep/openknowledge-core/bridge';
import type { FrontmatterMap } from '@inkeep/openknowledge-core/frontmatter/schema';
import { useLingui } from '@lingui/react/macro';
import { useEffect, useRef, useState } from 'react';
import { AssetUploadPlaceholder } from '@/components/AssetUploadPlaceholder';
import { MediaUnavailable } from '@/components/MediaUnavailable';
import { PickedCoverImage } from '@/components/PickedCoverImage';
import {
  coverKeysShownOver,
  focalYToObjectPosition,
  pageCoverAssetPath,
  pageIconAssetPath,
  parseFocalY,
  pickCoverKey,
  type ResolvedPageCover,
  type ResolvedPageIcon,
  resolvePageCover,
  resolvePageIcon,
} from '@/components/page-header-utils';
import { type PendingCoverPreview, usePendingCoverPreview } from '@/components/pending-page-covers';
import { useHeldAssetLinkFor } from '@/editor/components/asset-render-source';
import {
  type AssetVersion,
  useAssetUploadViewForPath,
  useAssetVersion,
} from '@/editor/components/asset-upload-view';
import { withPreviewTabPromotion } from '@/editor/preview-tab-promotion';
import { noteArrivedAssetLinks } from '@/lib/arriving-asset-links';
import { assetFileName } from '@/lib/asset-file-name';

interface PageHeaderProps {
  provider: HocuspocusProvider;
}

function readInitialSnapshot(provider: HocuspocusProvider): FrontmatterSnapshot {
  return readFrontmatterSnapshot(provider.document.getText('source').toString());
}

function coverAssetPathIn(map: FrontmatterMap): string | null {
  const key = pickCoverKey(map);
  return key ? pageCoverAssetPath(map[key]) : null;
}

export function PageHeader({ provider }: PageHeaderProps) {
  const [snapshot, setSnapshot] = useState<FrontmatterSnapshot>(() =>
    readInitialSnapshot(provider),
  );
  const bindingRef = useRef<FrontmatterBinding | null>(null);
  const { canEdit } = useDocumentAccess(provider);

  useEffect(() => {
    const next = withPreviewTabPromotion(
      bindFrontmatterDoc(provider),
      provider.configuration.name ?? '',
    );
    bindingRef.current = next;
    const initial = next.current();
    let coverPath = coverAssetPathIn(initial.map);
    setSnapshot(initial);
    const unsub = next.subscribe((s, source) => {
      const nextCoverPath = coverAssetPathIn(s.map);
      if (source === 'remote' && nextCoverPath !== null && nextCoverPath !== coverPath) {
        noteArrivedAssetLinks([nextCoverPath]);
      }
      coverPath = nextCoverPath;
      setSnapshot(s);
    });
    return () => {
      unsub();
      next.dispose();
      bindingRef.current = null;
    };
  }, [provider]);

  const preview = usePendingCoverPreview(
    provider.configuration.name ?? null,
    coverKeysShownOver(snapshot.map),
    snapshot.map,
  );
  const coverKey = preview?.key ?? pickCoverKey(snapshot.map);
  const coverValue = coverKey ? snapshot.map[coverKey] : undefined;
  const coverAssetPath = pageCoverAssetPath(coverValue);
  const coverVersion = useAssetVersion(coverAssetPath);
  const iconAssetPath = pageIconAssetPath(snapshot.map.icon);
  const iconVersion = useAssetVersion(iconAssetPath);
  const icon = resolvePageIcon(snapshot.map.icon, iconVersion);
  const cover = resolvePageCover(coverValue, coverVersion);
  const focalY = coverKey ? parseFocalY(snapshot.map[`${coverKey}_y`]) : null;

  const hasCover = preview !== null || cover.kind === 'url' || cover.kind === 'path';
  const hasIcon = icon.kind !== 'unsupported';

  if (!hasCover && !hasIcon) return null;

  return (
    <div
      className="page-header editor-content-aligned"
      data-has-cover={hasCover ? 'true' : 'false'}
      data-has-icon={hasIcon ? 'true' : 'false'}
      data-testid="page-header"
    >
      {hasCover && coverKey ? (
        <CoverBanner
          readOnly={!canEdit}
          cover={cover}
          assetPath={coverAssetPath}
          version={coverVersion}
          focalY={focalY}
          preview={preview}
          onCommitFocalY={(y) => {
            const b = bindingRef.current;
            if (!b) return;
            const result = b.patch({ [`${coverKey}_y`]: y });
            if (!result.ok) {
              console.warn('[PageHeader] focal-Y patch rejected:', result.error);
            }
          }}
        />
      ) : null}
      {hasIcon ? (
        <PageIconBlock
          icon={icon}
          hasCover={hasCover}
          assetPath={iconAssetPath}
          version={iconVersion}
        />
      ) : null}
    </div>
  );
}

interface CoverBannerProps {
  readOnly: boolean;
  cover: ResolvedPageCover;
  assetPath: string | null;
  version: AssetVersion;
  focalY: number | null;
  preview: PendingCoverPreview | null;
  onCommitFocalY: (y: number) => void;
}

function CoverBanner(props: CoverBannerProps) {
  const { assetPath, preview, focalY } = props;
  const view = useAssetUploadViewForPath(preview?.kind === 'picked' ? null : assetPath);
  if (view.kind !== 'ready') {
    return (
      <div
        className="page-header-cover"
        data-testid="page-header-cover"
        data-upload-state={view.kind}
      >
        {preview === null ? null : (
          <PickedCoverImage
            file={preview.file}
            className="page-header-cover-img absolute inset-0"
            style={{ objectPosition: focalYToObjectPosition(focalY) }}
          />
        )}
        <div className="relative flex h-full w-full items-center justify-center p-4">
          <AssetUploadPlaceholder
            view={view}
            fileName={assetFileName(assetPath ?? '')}
            className="bg-background"
          />
        </div>
      </div>
    );
  }
  return <CoverImage {...props} />;
}

function CoverImage({
  cover,
  assetPath,
  version,
  focalY,
  onCommitFocalY,
  readOnly,
  preview,
}: CoverBannerProps) {
  const { t } = useLingui();
  const showsCover = preview?.kind !== 'picked';
  const positionLocked = readOnly || !showsCover;
  const link = useHeldAssetLinkFor(showsCover && cover.kind === 'path' ? assetPath : null, version);
  const [dragY, setDragY] = useState<number | null>(null);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const dragStartRef = useRef<{ clientY: number; focal: number } | null>(null);
  const displayY = dragY ?? focalY;
  const objectPosition = focalYToObjectPosition(displayY);
  const percent = Math.round((displayY ?? 0.5) * 100);
  const coverFailed = link?.failed === true;
  const handedOff = preview?.kind === 'handing-off' ? preview.handedOff : null;

  useEffect(() => {
    if (coverFailed) handedOff?.();
  }, [coverFailed, handedOff]);

  function onPointerDown(e: React.PointerEvent<HTMLDivElement>) {
    if (positionLocked || e.button !== 0) return;
    if (e.pointerType === 'touch') return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragStartRef.current = { clientY: e.clientY, focal: focalY ?? 0.5 };
  }

  function onPointerMove(e: React.PointerEvent<HTMLDivElement>) {
    const start = dragStartRef.current;
    const el = wrapperRef.current;
    if (!start || !el) return;
    const rect = el.getBoundingClientRect();
    if (rect.height === 0) return;
    const delta = (start.clientY - e.clientY) / rect.height;
    let next = start.focal + delta;
    if (next < 0) next = 0;
    if (next > 1) next = 1;
    setDragY(next);
  }

  function releaseDrag(e: React.PointerEvent<HTMLDivElement>) {
    if (!dragStartRef.current) return;
    dragStartRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    const committed = dragY;
    setDragY(null);
    if (committed !== null && committed !== focalY) {
      onCommitFocalY(Math.round(committed * 100) / 100);
    }
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLDivElement>) {
    if (positionLocked) return;
    const current = focalY ?? 0.5;
    let next: number | null = null;
    if (e.key === 'ArrowUp' || e.key === 'ArrowRight') next = Math.min(1, current + 0.05);
    else if (e.key === 'ArrowDown' || e.key === 'ArrowLeft') next = Math.max(0, current - 0.05);
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = 1;
    else return;
    e.preventDefault();
    onCommitFocalY(Math.round(next * 100) / 100);
  }

  if (link?.failed)
    return (
      <div
        className="page-header-cover flex items-center justify-center p-4"
        data-testid="page-header-cover"
      >
        <MediaUnavailable onRetry={link.retry} />
      </div>
    );

  return (
    <div className="page-header-cover" data-testid="page-header-cover">
      <div
        ref={wrapperRef}
        role="slider"
        tabIndex={positionLocked ? -1 : 0}
        aria-disabled={positionLocked}
        aria-label={t`Cover focal position`}
        aria-orientation="vertical"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        aria-valuetext={t`${percent}% from top`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={releaseDrag}
        onPointerCancel={releaseDrag}
        onKeyDown={onKeyDown}
        className="page-header-cover-slider"
        data-testid="page-header-cover-slider"
        data-dragging={dragY !== null || undefined}
      >
        {showsCover ? (
          <img
            key={link?.attempt}
            src={link ? link.src : cover.value}
            onLoad={(event) => {
              link?.loaded(event.currentTarget.src);
              if (preview?.kind === 'handing-off') preview.handedOff();
            }}
            onError={(event) => {
              link?.loadFailed(event.currentTarget.src);
              if (link === null && preview?.kind === 'handing-off') preview.handedOff();
            }}
            alt=""
            draggable={false}
            loading="lazy"
            referrerPolicy="no-referrer"
            className="page-header-cover-img"
            style={{ objectPosition }}
          />
        ) : null}
        {preview === null ? null : (
          <PickedCoverImage
            file={preview.file}
            className={
              showsCover ? 'page-header-cover-img absolute inset-0' : 'page-header-cover-img'
            }
            style={{ objectPosition }}
          />
        )}
      </div>
    </div>
  );
}

function PageIconBlock({
  icon,
  hasCover,
  assetPath,
  version,
}: {
  icon: ResolvedPageIcon;
  hasCover: boolean;
  assetPath: string | null;
  version: AssetVersion;
}) {
  const link = useHeldAssetLinkFor(icon.kind === 'path' ? assetPath : null, version);
  const overlay = hasCover ? 'page-header-icon page-header-icon--with-cover' : 'page-header-icon';
  if (link?.failed)
    return (
      <span
        className={hasCover ? 'relative -mt-9 mb-1 inline-flex' : 'mt-3 mb-1 inline-flex'}
        data-testid="page-header-icon"
        data-kind={icon.kind}
      >
        <MediaUnavailable onRetry={link.retry} />
      </span>
    );
  if (icon.kind === 'emoji') {
    return (
      <span className={overlay} data-testid="page-header-icon" data-kind="emoji">
        {icon.value}
      </span>
    );
  }
  return (
    <span className={overlay} data-testid="page-header-icon" data-kind={icon.kind}>
      <img
        key={link?.attempt}
        src={link ? link.src : icon.value}
        onLoad={link ? (event) => link.loaded(event.currentTarget.src) : undefined}
        onError={link ? (event) => link.loadFailed(event.currentTarget.src) : undefined}
        alt=""
        draggable={false}
        referrerPolicy="no-referrer"
        className="page-header-icon-img"
      />
    </span>
  );
}
