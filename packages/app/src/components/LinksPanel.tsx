// oxlint-disable ok/no-raw-html-interactive-element -- pre-rule backlog — file uses raw <button>/<input>/<textarea> awaiting shadcn migration; tracked at https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-raw-html-interactive-element
// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import { parseCloudPageLink } from '@inkeep/openknowledge-core/cloud-desktop-link';
import { isExcalidrawDocFile } from '@inkeep/openknowledge-core/constants/upload';
import { DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import type { ForwardLinkAssetReference } from '@inkeep/openknowledge-core/schemas/api';
import { Trans, useLingui } from '@lingui/react/macro';
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  File,
  Folder,
  Image as ImageIcon,
  TriangleAlert,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { useLinkedFilePath } from '@/components/linked-document-path';
import { usePageList } from '@/components/PageListContext';
import { isKnownPageOrTextPath } from '@/components/page-membership';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/base-collapsible';
import { Separator } from '@/components/ui/base-separator';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelError,
  PanelTitle,
} from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { LINT_NAV_EVENT, type LintNavDetail } from '@/editor/lint-nav';
import { rememberPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { routeHref } from '@/lib/app-route';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { getBrainScopeGeneration } from '@/lib/brain-scope';
import { cloudLoadErrorMessage } from '@/lib/cloud-network-error';
import {
  type CreatePageSeed,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
  writeCreatedPageHash,
} from '@/lib/create-page';
import { useResourceQuery } from '@/lib/data/resource';
import { backlinks as backlinksResource } from '@/lib/data/resources/backlinks';
import { forwardLinks } from '@/lib/data/resources/forward-links';
import { hashFromDocPath, hashFromFolderPath } from '@/lib/doc-hash';
import { missingTargetDialogSeed } from '@/lib/doc-paths';
import {
  dispatchExternalLinkClick,
  isAllowedExternalLink,
  isPageSchemeAddress,
} from '@/lib/external-link';
import { useLinkIndexBuilding } from '@/lib/link-index-building';
import { isShownBrainFileAddress } from '@/lib/own-link-hand-off';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';

const INITIAL_VISIBLE = 5;

function compactDocPath(documentPath: string): string {
  const segments = documentPath.split('/');
  if (segments.length <= 2) return documentPath;
  return `…/${segments.slice(-2).join('/')}`;
}

function SectionTrigger({
  title,
  count,
  isLoading,
}: {
  title: string;
  count: number | null;
  isLoading: boolean;
}) {
  return (
    <CollapsibleTrigger className="group flex w-full cursor-pointer items-center px-5 py-3 text-left transition-colors hover:bg-muted/40">
      <span className="flex items-center gap-2.5">
        <ChevronDown className="size-3.5 -rotate-90 text-muted-foreground transition-transform group-data-[panel-open]:rotate-0" />
        <PanelTitle>{title}</PanelTitle>
        {!isLoading && count !== null && <PanelCount>{count}</PanelCount>}
      </span>
    </CollapsibleTrigger>
  );
}

function ListingFailedNotice({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2 px-3">
      <PanelError>{message}</PanelError>
      <Button variant="outline" size="xs" onClick={onRetry}>
        <Trans>Try again</Trans>
      </Button>
    </div>
  );
}

function ShowMoreButton({
  total,
  expanded,
  onToggle,
}: {
  total: number;
  expanded: boolean;
  onToggle: () => void;
}) {
  if (total <= INITIAL_VISIBLE) return null;
  const hidden = total - INITIAL_VISIBLE;
  return (
    <button
      type="button"
      aria-expanded={expanded}
      className="mt-2 inline-flex cursor-pointer items-center gap-1 px-3 text-xs text-muted-foreground transition-colors hover:text-foreground"
      onClick={onToggle}
    >
      {expanded ? <ChevronDown className="size-3" /> : <ChevronRight className="size-3" />}
      <span>{expanded ? <Trans>Show fewer</Trans> : <Trans>Show {hidden} more</Trans>}</span>
    </button>
  );
}

interface LinkRowProps {
  icon: ReactNode;
  iconColorClass?: string;
  rowTooltip?: string;
  title: string;
  path?: string;
  anchor?: string | null;
  titleHover?: string;
  ariaLabel?: string;
  href?: string;
  external?: boolean;
  opensLocally?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  trailing?: ReactNode;
}

function LinkRow({
  icon,
  iconColorClass,
  rowTooltip,
  title,
  path,
  anchor,
  titleHover,
  ariaLabel,
  href,
  external,
  opensLocally = false,
  disabled,
  onClick,
  trailing,
}: LinkRowProps) {
  const showPath = path !== undefined && path !== title;
  const iconNode = (
    <span className={cn('mt-0.5 shrink-0', iconColorClass ?? 'text-muted-foreground')}>{icon}</span>
  );

  const overlayClassName =
    'block w-full truncate text-left font-medium text-foreground no-underline outline-none after:absolute after:inset-0 after:rounded-md focus-visible:outline-hidden focus-visible:after:ring-2 focus-visible:after:ring-ring';
  const primaryInteractive = href ? (
    <a
      href={href}
      target={external ? '_blank' : undefined}
      rel={external ? 'noopener noreferrer' : undefined}
      aria-label={ariaLabel}
      title={titleHover}
      onClick={
        external
          ? (event) => {
              if (parseCloudPageLink(href) !== null && !isShownBrainFileAddress(href))
                dispatchExternalLinkClick(event, href, true);
            }
          : onClick
      }
      className={overlayClassName}
    >
      {title}
      {external ? (
        <span className="sr-only">
          {' '}
          {opensLocally ? (
            <Trans>(opens in its default app or shows it in its folder)</Trans>
          ) : (
            <Trans>(opens in a new tab or window)</Trans>
          )}
        </span>
      ) : null}
    </a>
  ) : (
    <button
      type="button"
      aria-label={ariaLabel}
      title={titleHover}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        overlayClassName,
        'cursor-pointer bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-60',
      )}
    >
      {title}
    </button>
  );

  const row = (
    <div className="group relative flex items-start gap-2.5 rounded-md px-3 py-2.5 transition-colors hover:bg-muted/80">
      <div className="mt-px flex items-center">{iconNode}</div>
      <div className="min-w-0 flex-1 space-y-0.5 text-1sm">
        {primaryInteractive}
        {showPath ? (
          <div className="truncate font-mono text-xs text-muted-foreground">
            {path}
            {anchor ? <span className="ml-1">· #{anchor}</span> : null}
          </div>
        ) : null}
      </div>
      {trailing ? <div className="mt-0.5 flex shrink-0 items-center">{trailing}</div> : null}
    </div>
  );

  if (rowTooltip) {
    return (
      <Tooltip>
        <TooltipTrigger render={row} />
        <TooltipContent side="top">{rowTooltip}</TooltipContent>
      </Tooltip>
    );
  }
  return row;
}

function BacklinksSection({
  documentPath,
  onDestinationRequested,
}: {
  documentPath: string;
  onDestinationRequested?: (documentPath: string) => void;
}) {
  const { t } = useLingui();
  const {
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const {
    data,
    isLoading: fetching,
    error,
    refetch,
  } = useResourceQuery(
    backlinksResource,
    { enabled: !loading && known && linkedPath !== undefined },
    linkedPath ?? '',
  );
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading = fetching || (known && linkedPath === undefined && listingError === null);
  useCloudOfflineRetry(error, () => void refetch());
  const building = useLinkIndexBuilding(error, () => void refetch());
  const backlinks = data?.items ?? [];
  const isUnresolvable = !loading && pageListError === null && !known && data !== undefined;
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
  }
  const visible = expanded ? backlinks : backlinks.slice(0, INITIAL_VISIBLE);

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Backlinks`}
        count={listingError !== null || error !== null || isUnresolvable ? null : backlinks.length}
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : error ? (
            <div className="px-3">
              <PanelError>{cloudLoadErrorMessage(error, t`Failed to load backlinks`)}</PanelError>
            </div>
          ) : backlinks.length === 0 && !isLoading ? (
            <div className="px-3">
              <PanelEmpty>
                <Trans>No pages link here yet.</Trans>
              </PanelEmpty>
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">
                {visible.map((backlink) => {
                  const backlinkPath = DocumentPathSchema.parse(backlink.path);
                  const backlinkDocumentPath = documentIndex.listedPath(backlinkPath);
                  return (
                    <LinkRow
                      key={backlink.id}
                      icon={<File className="size-3.5" />}
                      title={backlink.title}
                      path={compactDocPath(backlink.path)}
                      titleHover={backlink.path}
                      anchor={backlink.anchor}
                      href={routeHref(hashFromDocPath(backlinkPath, backlink.anchor))}
                      onClick={() => {
                        if (backlinkDocumentPath !== undefined)
                          onDestinationRequested?.(backlinkDocumentPath);
                      }}
                    />
                  );
                })}
              </div>
              <ShowMoreButton
                total={backlinks.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ForwardLinksSection({
  documentPath,
  onDestinationRequested,
}: {
  documentPath: string;
  onDestinationRequested?: (documentPath: string) => void;
}) {
  const { t } = useLingui();
  const {
    addPage,
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading: pagesLoading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const {
    data,
    isLoading: fetching,
    error,
    refetch,
  } = useResourceQuery(
    forwardLinks,
    { enabled: !pagesLoading && known && linkedPath !== undefined },
    linkedPath ?? '',
  );
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading = fetching || (known && linkedPath === undefined && listingError === null);
  useCloudOfflineRetry(error, () => void refetch());
  const building = useLinkIndexBuilding(error, () => void refetch());
  const items = data?.items ?? [];
  const links = knownRows(items);
  const hasOnlyUnsupportedLinks = items.length > 0 && links.length === 0;
  const isUnresolvable = !pagesLoading && pageListError === null && !known && data !== undefined;
  const [creatingKey, setCreatingKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
    setCreatingKey(null);
  }
  const visible = expanded ? links : links.slice(0, INITIAL_VISIBLE);

  async function handleCreatePage(seed: CreatePageSeed, key: string) {
    if (creatingKey) return;
    setCreatingKey(key);
    const scopeGeneration = getBrainScopeGeneration();
    try {
      await createPageFromSeedAndUpdate(seed, {
        addPage,
        onCreated: (createdPath) => {
          onDestinationRequested?.(createdPath);
          writeCreatedPageHash(createdPath, scopeGeneration);
        },
      });
      setCreatingKey(null);
    } catch (err) {
      showCreatePageFailure(err);
      setCreatingKey(null);
    }
  }

  function renderRow(link: (typeof links)[number]) {
    if (link.kind === 'external') {
      const titleIsUrl = link.title === link.url;
      if (!isAllowedExternalLink(link.url) && !isPageSchemeAddress(link.url)) {
        return (
          <LinkRow
            key={`ext:${link.url}`}
            icon={<ArrowUpRight className="size-3.5" />}
            title={link.title}
            path={titleIsUrl ? undefined : link.url}
            titleHover={link.url}
            disabled
          />
        );
      }
      const opensLocally = isShownBrainFileAddress(link.url);
      return (
        <LinkRow
          key={`ext:${link.url}`}
          icon={<ArrowUpRight className="size-3.5" />}
          rowTooltip={
            opensLocally
              ? t`Opens in its default app or shows it in its folder`
              : t`Opens in a new tab or window`
          }
          title={link.title}
          path={titleIsUrl ? undefined : link.url}
          titleHover={link.url}
          href={link.url}
          external
          opensLocally={opensLocally}
        />
      );
    }

    const path = compactDocPath(link.target);

    if (link.kind === 'folder') {
      const linkTitle = compactDocPath(link.path);
      return (
        <LinkRow
          key={`folder:${link.target}`}
          icon={<Folder className="size-3.5" />}
          iconColorClass="text-info"
          ariaLabel={t`Folder target: ${linkTitle}. Click to open the overview.`}
          title={linkTitle}
          titleHover={link.path}
          href={routeHref(hashFromFolderPath(link.path))}
          onClick={() => onDestinationRequested?.(link.path)}
        />
      );
    }

    const key = `doc:${link.target}:${link.anchor ?? ''}`;

    if (link.kind === 'missing_document' && isExcalidrawDocFile(link.target)) {
      const linkTitle = path;
      return (
        <LinkRow
          key={key}
          icon={<TriangleAlert className="size-3.5" />}
          iconColorClass="text-warning"
          rowTooltip={t`Missing board`}
          ariaLabel={t`Missing board: ${linkTitle}.`}
          title={linkTitle}
          path={path}
          titleHover={link.target}
          anchor={link.anchor}
          disabled
        />
      );
    }

    if (link.kind === 'missing_document') {
      const linkTitle = path;
      const seed = missingTargetDialogSeed(link.target);
      return (
        <LinkRow
          key={key}
          icon={<TriangleAlert className="size-3.5" />}
          iconColorClass="text-warning"
          rowTooltip={creatingKey === key ? t`Creating page` : t`Missing page — click to create`}
          ariaLabel={
            creatingKey === key
              ? t`Creating page: ${linkTitle}.`
              : t`Missing page: ${linkTitle}. Click to create.`
          }
          title={linkTitle}
          path={path}
          titleHover={link.target}
          anchor={link.anchor}
          disabled={creatingKey !== null || pagesLoading}
          onClick={() => void handleCreatePage(seed, key)}
        />
      );
    }

    const linkedPath = DocumentPathSchema.parse(link.path);
    const linkedDocumentPath = documentIndex.listedPath(linkedPath);
    return (
      <LinkRow
        key={key}
        icon={<File className="size-3.5" />}
        title={link.title === link.target ? compactDocPath(link.path) : link.title}
        path={compactDocPath(link.path)}
        titleHover={link.path}
        anchor={link.anchor}
        href={routeHref(hashFromDocPath(linkedPath, link.anchor))}
        onClick={() => {
          if (linkedDocumentPath !== undefined) onDestinationRequested?.(linkedDocumentPath);
        }}
      />
    );
  }

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Outgoing`}
        count={
          listingError !== null || error !== null || isUnresolvable || hasOnlyUnsupportedLinks
            ? null
            : links.length
        }
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : error ? (
            <div className="px-3">
              <PanelError>
                {cloudLoadErrorMessage(error, t`Failed to load outgoing links`)}
              </PanelError>
            </div>
          ) : links.length === 0 && !isLoading ? (
            <div className="px-3">
              {hasOnlyUnsupportedLinks ? (
                <UnsupportedLinks />
              ) : (
                <PanelEmpty>
                  <Trans>This page doesn't link to anything yet.</Trans>
                </PanelEmpty>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">{visible.map(renderRow)}</div>
              <ShowMoreButton
                total={links.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function UnsupportedLinks() {
  const { t } = useLingui();
  return (
    <PanelEmpty>
      {isDesktopPage()
        ? t`This version of OpenKnowledge can't show these links. Update the app, then try again.`
        : t`This version of OpenKnowledge can't show these links. Reload the page to get the latest version.`}
    </PanelEmpty>
  );
}

function LocalFilesSection({
  documentPath,
  onDestinationComplete,
}: {
  documentPath: string;
  onDestinationComplete?: (target?: HTMLElement) => void;
}) {
  const { t } = useLingui();
  const {
    pages,
    documentIndex,
    filePaths,
    assetPaths,
    loading: pagesLoading,
    error: pageListError,
    refetch: refetchListing,
  } = usePageList();
  const known = isKnownPageOrTextPath({ pages, filePaths, assetPaths }, documentPath);
  const linkedPath = useLinkedFilePath(documentPath, { documentIndex, assetPaths });
  const {
    data,
    isLoading: fetching,
    error,
    refetch,
  } = useResourceQuery(
    forwardLinks,
    { enabled: !pagesLoading && known && linkedPath !== undefined },
    linkedPath ?? '',
  );
  const listingError = linkedPath === undefined ? pageListError : null;
  const isLoading = fetching || (known && linkedPath === undefined && listingError === null);
  useCloudOfflineRetry(error, () => void refetch());
  const building = useLinkIndexBuilding(error, () => void refetch());
  const isUnresolvable = !pagesLoading && pageListError === null && !known && data !== undefined;
  const [expanded, setExpanded] = useState(false);
  const [prevPath, setPrevPath] = useState(documentPath);
  if (prevPath !== documentPath) {
    setPrevPath(documentPath);
    setExpanded(false);
  }
  const assets = data?.assets;
  const supported = knownRows(assets ?? []);
  const hasOnlyUnsupportedAssets =
    assets !== undefined && assets.length > 0 && supported.length === 0;
  const rows = supported.flatMap((asset) =>
    asset.references.map((reference) => ({ asset, reference })),
  );
  const visible = expanded ? rows : rows.slice(0, INITIAL_VISIBLE);

  function navigateToReference(reference: ForwardLinkAssetReference): void {
    const detail: LintNavDetail = {
      documentPath,
      line: reference.line + 1,
      column: reference.column + 1,
      onNavigated: onDestinationComplete,
    };
    rememberPendingSourceNavigation(documentPath, { kind: 'lint', detail });
    window.dispatchEvent(new CustomEvent(LINT_NAV_EVENT, { detail }));
  }

  function renderAssetRow({
    asset,
    reference,
  }: {
    asset: (typeof supported)[number];
    reference: ForwardLinkAssetReference;
  }) {
    const isImage = reference.role === 'image';
    const exists = asset.kind === 'resolved' || asset.kind === 'untracked';
    const identity = exists ? asset.path : asset.target;
    const excluded = !exists && asset.reason === 'excluded';
    const missing = asset.kind === 'missing';
    const statusWord = excluded ? t`Excluded` : missing ? t`Missing` : t`Unresolvable`;
    const line = reference.line + 1;
    const ariaLabel = exists
      ? isImage
        ? t`Image ${identity}, line ${line}. Go to reference.`
        : t`File ${identity}, line ${line}. Go to reference.`
      : excluded
        ? isImage
          ? t`Excluded image ${identity}, line ${line}. Go to reference.`
          : t`Excluded file ${identity}, line ${line}. Go to reference.`
        : missing
          ? isImage
            ? t`Missing image ${identity}, line ${line}. Go to reference.`
            : t`Missing file ${identity}, line ${line}. Go to reference.`
          : isImage
            ? t`Unresolvable image ${identity}, line ${line}. Go to reference.`
            : t`Unresolvable file ${identity}, line ${line}. Go to reference.`;
    return (
      <LinkRow
        key={`asset:${asset.kind}:${asset.target}:${reference.line}:${reference.column}`}
        icon={isImage ? <ImageIcon className="size-3.5" /> : <File className="size-3.5" />}
        iconColorClass={exists ? undefined : 'text-warning'}
        title={compactDocPath(identity)}
        titleHover={identity}
        ariaLabel={ariaLabel}
        trailing={
          exists ? undefined : (
            <Badge variant="outline" className="font-normal text-muted-foreground">
              {statusWord}
            </Badge>
          )
        }
        onClick={() => navigateToReference(reference)}
      />
    );
  }

  return (
    <Collapsible defaultOpen>
      <SectionTrigger
        title={t`Assets`}
        count={
          listingError !== null || error !== null || isUnresolvable || hasOnlyUnsupportedAssets
            ? null
            : rows.length
        }
        isLoading={isLoading}
      />
      <CollapsibleContent>
        <div className="px-2 pb-3" aria-busy={isLoading}>
          {listingError !== null ? (
            <ListingFailedNotice message={listingError} onRetry={() => void refetchListing()} />
          ) : isUnresolvable ? (
            <div className="px-3">
              <PanelEmpty role="status">
                <Trans>This page is no longer at this path.</Trans>
              </PanelEmpty>
            </div>
          ) : building ? (
            <div className="px-3">
              <PanelEmpty role="status" className="flex items-center gap-2">
                <Spinner aria-hidden="true" className="size-3.5" />
                <Trans>Preparing links</Trans>
              </PanelEmpty>
            </div>
          ) : error ? (
            <div className="px-3">
              <PanelError>{cloudLoadErrorMessage(error, t`Failed to load assets`)}</PanelError>
            </div>
          ) : assets === undefined && !isLoading ? (
            <div className="px-3">
              <PanelEmpty>
                <Trans>Asset details aren't available yet.</Trans>
              </PanelEmpty>
            </div>
          ) : rows.length === 0 && !isLoading ? (
            <div className="px-3">
              {hasOnlyUnsupportedAssets ? (
                <UnsupportedLinks />
              ) : (
                <PanelEmpty>
                  <Trans>This page references no assets.</Trans>
                </PanelEmpty>
              )}
            </div>
          ) : (
            <>
              <div className="flex flex-col gap-1">{visible.map(renderAssetRow)}</div>
              <ShowMoreButton
                total={rows.length}
                expanded={expanded}
                onToggle={() => setExpanded((prev) => !prev)}
              />
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

export function LinksPanel({
  documentPath,
  className = '',
  onDestinationRequested,
  onDestinationComplete,
}: {
  documentPath: string;
  className?: string;
  onDestinationRequested?: (documentPath: string) => void;
  onDestinationComplete?: (target?: HTMLElement) => void;
}) {
  return (
    <Panel className={className}>
      <PanelBody className="px-0 py-0">
        <ForwardLinksSection
          documentPath={documentPath}
          onDestinationRequested={onDestinationRequested}
        />
        <Separator />
        <LocalFilesSection
          documentPath={documentPath}
          onDestinationComplete={onDestinationComplete}
        />
        <Separator />
        <BacklinksSection
          documentPath={documentPath}
          onDestinationRequested={onDestinationRequested}
        />
      </PanelBody>
    </Panel>
  );
}
