// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import type { HocuspocusProvider } from '@hocuspocus/provider';
import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import { publicApiNotFoundResource } from '@inkeep/openknowledge-core/public-api';
import {
  extractHeadings,
  resolveHeadingMentions,
} from '@inkeep/openknowledge-core/utils/heading-scan';
import type { HeadingEntry } from '@inkeep/openknowledge-core/utils/slug';
import { Trans, useLingui } from '@lingui/react/macro';
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { CopyButton } from '@/components/copy/CopyButton';
import { usePageList } from '@/components/PageListContext';
import { isKnownPagePath } from '@/components/page-membership';
import { Button } from '@/components/ui/base-button';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelTitle,
} from '@/components/ui/panel';
import { useDocumentEditorKind } from '@/components/use-document-editor-kind';
import { useDocumentContext } from '@/editor/DocumentContext';
import { type OutlineRowRef, withSlugOccurrences } from '@/editor/outline-heading-target';
import { rememberPendingSourceNavigation } from '@/editor/source-editor-navigation';
import { getSharedMarkdownManager } from '@/editor/utils/md-singleton';
import { useMentionName } from '@/hooks/use-mention-name';
import { type HeldHeading, useActiveHeading } from '@/hooks/useActiveHeading';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import { resetObservedResource, useResourceQuery } from '@/lib/data/resource';
import { ResourceError } from '@/lib/data/resource-error';
import { pageHeadings } from '@/lib/data/resources/page-headings';
import { emitDiagnosticBreadcrumb } from '@/lib/diagnostic-breadcrumb';
import {
  hashFromDocOrArtifactName,
  pushHashWithoutNavigation,
  readManagedHashHistoryEntry,
} from '@/lib/doc-hash';
import { documentLink, useDocumentLinkAddress } from '@/lib/document-link';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { ProfilerBoundary } from '@/lib/perf';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';

const OUTLINE_LOCAL_DERIVE_DEBOUNCE_MS = 300;
const OUTLINE_OPEN_PAGE_WAIT_MS = 30_000;

interface LocalHeadings {
  readonly provider: HocuspocusProvider;
  readonly headings: HeadingEntry[];
}

function useLocalHeadings(
  provider: HocuspocusProvider | null,
  trustLocalCopy: boolean,
): HeadingEntry[] | null {
  const [local, setLocal] = useState<LocalHeadings | null>(null);
  const publishingFor = useRef<HocuspocusProvider | null>(null);

  useEffect(() => {
    if (!provider) return;
    const ytext = provider.document.getText('source');
    let publishing = false;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    const publish = () => {
      setLocal({ provider, headings: extractHeadings(ytext.toString()) });
    };
    const onSynced = () => {
      const followsCopy = trustLocalCopy || publishingFor.current === provider;
      if (publishing || !(followsCopy || provider.isSynced)) return;
      publishing = true;
      publishingFor.current = provider;
      publish();
    };
    const onChange = () => {
      if (!publishing) return;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        publish();
      }, OUTLINE_LOCAL_DERIVE_DEBOUNCE_MS);
    };
    onSynced();
    provider.on('synced', onSynced);
    ytext.observe(onChange);
    return () => {
      provider.off('synced', onSynced);
      ytext.unobserve(onChange);
      if (debounceTimer !== null) clearTimeout(debounceTimer);
    };
  }, [provider, trustLocalCopy]);

  return provider !== null && local?.provider === provider ? local.headings : null;
}

function offlineCause(error: Error | null): Error | string | null {
  return error instanceof ResourceError &&
    error.cause instanceof BrainApiUnavailableError &&
    error.cause.reason === 'no-client'
    ? cloudUnavailableOfflineCopy()
    : error;
}

function isPageNotOnServer(error: Error | null): boolean {
  return error instanceof ResourceError && publicApiNotFoundResource(error.cause) === 'document';
}

function subscribeToSynced(provider: HocuspocusProvider | null, onChange: () => void) {
  if (!provider) return () => {};
  provider.on('synced', onChange);
  provider.on('close', onChange);
  return () => {
    provider.off('synced', onChange);
    provider.off('close', onChange);
  };
}

function useProviderSynced(provider: HocuspocusProvider | null): boolean {
  return useSyncExternalStore(
    (onChange) => subscribeToSynced(provider, onChange),
    () => provider?.isSynced ?? false,
  );
}

const LEVEL_W = 12;
const MARKER_SIZE = 6;

function outlineHeadingId(documentPath: string, slug: string): string {
  return `outline-heading-${encodeURIComponent(documentPath)}-${slug}`;
}

function revealOutlineRow(row: HTMLElement | null | undefined) {
  if (!row) return;
  const panel = row.closest<HTMLElement>('[data-slot="panel-body"]');
  if (!panel) return;

  const { scrollPaddingTop, scrollPaddingBottom } = getComputedStyle(panel);
  const { top, bottom } = row.getBoundingClientRect();
  const scrollportTop = panel.getBoundingClientRect().top + panel.clientTop;
  const panelTop = scrollportTop + Number.parseFloat(scrollPaddingTop);
  const panelBottom = scrollportTop + panel.clientHeight - Number.parseFloat(scrollPaddingBottom);

  if (top < panelTop) {
    panel.scrollTop += top - panelTop;
  } else if (bottom > panelBottom) {
    panel.scrollTop += bottom - panelBottom;
  }
}

export interface OutlineNavDetail {
  documentPath: string;
  index: number;
  slug: string;
  occurrence: number;
  mode: 'wysiwyg' | 'source';
  onNavigated?: (target: HTMLElement) => void;
}

export const OUTLINE_NAV_EVENT = 'openknowledge:outline-nav';

export const OUTLINE_NAV_BREADCRUMB = 'ok-outline-nav';

export const OUTLINE_NAV_DISPATCH_BREADCRUMB = 'ok-outline-nav-dispatch';

export const OUTLINE_NAV_SETTLED_BREADCRUMB = 'ok-outline-nav-settled';

export function OutlinePanel(props: {
  documentPath: string;
  isSourceMode: boolean;
  className?: string;
  onNavigated?: (target: HTMLElement) => void;
}) {
  return (
    <ProfilerBoundary name="outline-panel">
      <OutlinePanelInner {...props} />
    </ProfilerBoundary>
  );
}

function OutlinePanelInner({
  documentPath,
  isSourceMode,
  className = '',
  onNavigated,
}: {
  documentPath: string;
  isSourceMode: boolean;
  className?: string;
  onNavigated?: (target: HTMLElement) => void;
}) {
  const { t } = useLingui();
  const linkAddress = useDocumentLinkAddress();
  const { pages, loading, error: pageListError } = usePageList();
  const { activeProvider, activePath, readOnlyDocument } = useDocumentContext();
  const isKnownPage =
    readOnlyDocument?.documentPath === documentPath || isKnownPagePath(pages, documentPath);
  const canResolve = !loading && isKnownPage;
  const editorKind = useDocumentEditorKind(documentPath);
  const hasOutline = editorKind === 'markdown';
  const kindPending = canResolve && editorKind === null;
  const localProvider =
    canResolve && hasOutline && activePath === documentPath ? activeProvider : null;
  const settingUp = usePresentedPendingBrain() !== null;
  const localSynced = useProviderSynced(localProvider);
  const localHeadings = useLocalHeadings(localProvider, settingUp);
  const hasLocalHeadings = localHeadings !== null;
  const isFileView = useFileAccess() !== null;
  const awaitsLocalHeadings = (isFileView || settingUp) && hasOutline && !hasLocalHeadings;
  const [resolvedDoc, setResolvedDoc] = useState<string | null>(null);
  if (canResolve && resolvedDoc !== documentPath) setResolvedDoc(documentPath);
  const isUnresolvable =
    !loading && pageListError === null && !isKnownPage && resolvedDoc === documentPath;
  const remote = useResourceQuery(
    pageHeadings,
    {
      enabled:
        canResolve &&
        hasOutline &&
        !isFileView &&
        !settingUp &&
        !localSynced &&
        !hasLocalHeadings &&
        !isManagedArtifactRoom(documentPath),
    },
    documentPath,
  );
  const { isLoading, status, refetch } = remote;
  const [openPageWaitEndedFor, setOpenPageWaitEndedFor] = useState<string | null>(null);
  const awaitsOpenPage =
    localProvider !== null &&
    !hasLocalHeadings &&
    remote.data === undefined &&
    openPageWaitEndedFor !== documentPath &&
    isPageNotOnServer(remote.error);
  const error = hasOutline && localHeadings === null && !awaitsOpenPage ? remote.error : null;
  const headings = hasOutline ? (localHeadings ?? remote.data?.items ?? []) : [];
  const hasMentions = headings.some((heading) => heading.text.includes('<@'));
  const mentionName = useMentionName(canResolve && hasMentions);
  const labels = headings.map(
    (heading) =>
      getSharedMarkdownManager().readHeadingLabel(heading.level, heading.text, mentionName) ??
      resolveHeadingMentions(heading.text, mentionName),
  );
  useCloudOfflineRetry(offlineCause(error), () => void refetch());
  const recordedFailure = useRef<string | null>(null);

  useEffect(() => {
    if (status === 'success') recordedFailure.current = null;
    if (error === null) return;
    const failure = `${documentPath}\n${String(error)}`;
    if (recordedFailure.current === failure) return;
    recordedFailure.current = failure;
    console.error('[outline] heading request failed', { documentPath, error });
  }, [error, status, documentPath]);

  useEffect(() => {
    if (!awaitsOpenPage) return;
    const timer = setTimeout(
      () => setOpenPageWaitEndedFor(documentPath),
      OUTLINE_OPEN_PAGE_WAIT_MS,
    );
    return () => clearTimeout(timer);
  }, [awaitsOpenPage, documentPath]);

  useEffect(() => {
    if (isUnresolvable || hasLocalHeadings) void resetObservedResource(pageHeadings, documentPath);
  }, [isUnresolvable, hasLocalHeadings, documentPath]);

  const isResolving =
    loading ||
    kindPending ||
    isLoading ||
    awaitsLocalHeadings ||
    awaitsOpenPage ||
    (localSynced && localHeadings === null);
  const [heldHeading, setHeldHeading] = useState<HeldHeading | null>(null);
  const scrollport = useRef<HTMLDivElement>(null);
  const initialScroll = useRef<{ documentPath: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const panel = scrollport.current;
    if (panel) initialScroll.current = { documentPath, top: panel.scrollTop };
  }, [documentPath]);

  const activeSlug = useActiveHeading(headings, {
    isSourceMode,
    documentPath,
    held: heldHeading,
    onReveal(slug) {
      const initial = initialScroll.current;
      initialScroll.current = null;
      if (initial?.documentPath === documentPath && scrollport.current?.scrollTop !== initial.top)
        return;
      revealOutlineRow(
        document.getElementById(outlineHeadingId(documentPath, slug))?.parentElement,
      );
    },
  });
  const activeIndex = activeSlug ? headings.findIndex((h) => h.slug === activeSlug) : -1;

  function handleNav(index: number, { slug, occurrence }: OutlineRowRef) {
    pushHashWithoutNavigation(
      hashFromDocOrArtifactName(documentPath, slug),
      readManagedHashHistoryEntry(window.history.state)?.disposition ?? 'permanent',
    );
    const detail: OutlineNavDetail = {
      documentPath,
      index,
      slug,
      occurrence,
      mode: isSourceMode ? 'source' : 'wysiwyg',
      onNavigated,
    };
    if (detail.mode === 'source') {
      rememberPendingSourceNavigation(documentPath, { kind: 'outline', detail });
    }
    emitDiagnosticBreadcrumb(OUTLINE_NAV_DISPATCH_BREADCRUMB, {
      documentPath,
      index,
      mode: detail.mode,
      outlineCount: headings.length,
      headingLevel: headings[index]?.level,
      activeIndex,
    });
    window.dispatchEvent(new CustomEvent(OUTLINE_NAV_EVENT, { detail }));
    setHeldHeading({ documentPath, slug });
  }

  const activeLevel = activeIndex >= 0 ? headings[activeIndex].level : 1;
  const markerX = (activeLevel - 1) * LEVEL_W + (LEVEL_W - MARKER_SIZE) / 2;

  return (
    <Panel className={className}>
      <PanelHeader>
        <div className="flex min-w-0 items-center gap-2">
          <PanelTitle>
            <Trans>Outline</Trans>
          </PanelTitle>
          {!isResolving && !error && !isUnresolvable && <PanelCount>{headings.length}</PanelCount>}
        </div>
      </PanelHeader>
      <PanelBody ref={scrollport} className="scroll-py-4 px-3 py-2" aria-busy={isResolving}>
        {isUnresolvable ? (
          <PanelEmpty className="px-2" role="status">
            <Trans>This page is no longer at this path.</Trans>
          </PanelEmpty>
        ) : error ? (
          <PanelError className="px-2">
            {isCloudNetworkError(error)
              ? cloudUnavailableOfflineCopy()
              : t`Failed to load headings`}
          </PanelError>
        ) : headings.length === 0 && !isResolving ? (
          <PanelEmpty className="px-2">
            <Trans>No headings yet.</Trans>
          </PanelEmpty>
        ) : (
          <nav
            aria-label={t`Document outline`}
            className="relative [--outline-copy-reserve:--spacing(7)] [--outline-row-h:--spacing(8)] pointer-coarse:[--outline-copy-reserve:--spacing(10)] pointer-coarse:[--outline-row-h:--spacing(11)]"
          >
            {activeIndex >= 0 && (
              <div
                aria-hidden="true"
                className="pointer-events-none absolute left-0 top-0 rounded-full bg-primary motion-safe:[transition:transform_0.25s_var(--ease-out-strong)]"
                style={{
                  width: MARKER_SIZE,
                  height: MARKER_SIZE,
                  transform: `translate(${markerX}px, calc(${activeIndex} * var(--outline-row-h) + (var(--outline-row-h) - ${MARKER_SIZE}px) / 2))`,
                }}
              />
            )}
            {withSlugOccurrences(headings).map((heading, index) => {
              const isActive = heading.slug === activeSlug;
              const label = labels[index];
              const headingId = outlineHeadingId(documentPath, heading.slug);
              const link = documentLink(documentPath, heading.slug, linkAddress);
              return (
                <div
                  // biome-ignore lint/suspicious/noArrayIndexKey: headings are positionally stable per load
                  key={index}
                  className="group/outline-row relative flex h-(--outline-row-h) items-center"
                >
                  <Button
                    id={headingId}
                    variant="ghost"
                    type="button"
                    aria-current={isActive ? 'location' : undefined}
                    onClick={() => handleNav(index, heading)}
                    className={cn(
                      "min-w-0 flex-1 justify-start py-1.5 pe-1 text-start text-sm transition-colors group-hover/outline-row:bg-muted group-hover/outline-row:pe-(--outline-copy-reserve) [:where([class~='group/outline-row']):has(:focus-visible)_&]:pe-(--outline-copy-reserve) [@media(hover:none)]:pe-(--outline-copy-reserve) dark:group-hover/outline-row:bg-muted/50",
                      isActive
                        ? 'pe-(--outline-copy-reserve) font-medium text-[var(--secondary-panel-accent,var(--primary))]'
                        : 'text-muted-foreground group-hover/outline-row:text-foreground',
                    )}
                    style={{ paddingInlineStart: `${(heading.level - 1) * LEVEL_W + 20}px` }}
                    title={label}
                  >
                    <span className="truncate">{label}</span>
                  </Button>
                  <div
                    role="presentation"
                    onMouseDown={(event) => event.preventDefault()}
                    className={cn(
                      "absolute inset-y-0 end-0 flex items-center opacity-0 transition-opacity group-hover/outline-row:opacity-100 [:where([class~='group/outline-row']):has(:focus-visible)_&]:opacity-100 has-data-copy-state:opacity-100 [@media(hover:none)]:opacity-100 motion-reduce:transition-none",
                      isActive && 'opacity-100',
                    )}
                  >
                    <CopyButton
                      glyph="link"
                      text={link ?? ''}
                      label={t`Copy link to ${label}`}
                      disabled={link === null}
                    />
                  </div>
                </div>
              );
            })}
          </nav>
        )}
      </PanelBody>
    </Panel>
  );
}
