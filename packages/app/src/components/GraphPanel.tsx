// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import {
  parseBrainSkillBundleDoc,
  parseGlobalSkillBundleDoc,
} from '@inkeep/openknowledge-core/constants/cc1';
import {
  isOrphanMode,
  ORPHAN_MODES,
  type OrphanMode,
} from '@inkeep/openknowledge-core/constants/graph';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import type { KnownHubEntry, OrphanEntry } from '@inkeep/openknowledge-core/schemas/api';
import { resolveName } from '@inkeep/openknowledge-core/utils/target-namespace';
import { t } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { hashKey, useQuery } from '@tanstack/react-query';
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  Folder,
  Globe,
  Hexagon,
  Maximize2,
  Minimize2,
  X,
} from 'lucide-react';
import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { GraphLegend } from '@/components/GraphLegend';
import { GraphView } from '@/components/GraphView';
import { filterGraphSkillNodes, type GraphSkillVisibility } from '@/components/graph-skill-filter';
import { useGraphPalette } from '@/components/graph-theme';
import {
  type GraphNodeSelection,
  getHashForGraphDocSelection,
  serverDisplayIntent,
} from '@/components/graph-view-utils';
import { openWebNode } from '@/components/graph-web-node';
import { usePageList } from '@/components/PageListContext';
import { resolveTargetNavigationIntent } from '@/components/target-navigation-intent';
import { Button } from '@/components/ui/base-button';
import { ToggleGroup, ToggleGroupItem } from '@/components/ui/base-toggle-group';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import {
  Panel,
  PanelBody,
  PanelCount,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelTitle,
} from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { pushRoute } from '@/lib/app-route';
import { brainDirectoryScope, subscribeBrainDirectoryScope } from '@/lib/brain-directory-scope';
import { cloudUnavailableOfflineCopy } from '@/lib/cloud-connection-copy';
import { cloudLoadErrorMessage, isCloudNetworkError } from '@/lib/cloud-network-error';
import {
  CreatePageFailure,
  createPageFromSeedAndUpdate,
  showCreatePageFailure,
} from '@/lib/create-page';
import { useBrainReadScope } from '@/lib/data/brain-read-scope';
import { fullGraphReadOptions } from '@/lib/data/graph-reads';
import { queryClient } from '@/lib/data/query-client';
import { useResourceQuery } from '@/lib/data/resource';
import { hubs as hubsResource } from '@/lib/data/resources/hubs';
import { orphans as orphansResource } from '@/lib/data/resources/orphans';
import { hashFromDocOrArtifactName, hashFromDocPath } from '@/lib/doc-hash';
import { useLinkIndexBuilding } from '@/lib/link-index-building';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { isShownBrainFileAddress } from '@/lib/own-link-hand-off';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { cn } from '@/lib/utils';
import { useDeviceChoice } from '@/settings/root/device-choices';

const FULLSCREEN_HUB_LIMIT = 50;
const FULLSCREEN_ENTRY_BASE_CLASS_NAME =
  'block h-auto w-full bg-background/80 px-3 py-2 text-start font-normal dark:border-border dark:bg-background/80';
const FULLSCREEN_ENTRY_CLASS_NAME = `${FULLSCREEN_ENTRY_BASE_CLASS_NAME} hover:bg-accent hover:text-accent-foreground dark:hover:bg-accent`;

type FullscreenGraphMode = 'explore' | 'orphans' | 'hubs';
type FullscreenSkillVisibility = Exclude<GraphSkillVisibility, 'all'>;
type SkillReadStatus = 'ready' | 'loading' | 'building' | 'offline' | 'failed';
type SkillReadFailure = {
  queryHash: string;
  status: 'building' | 'offline' | 'failed';
};

function isSkillPath(documentPath: string): boolean {
  return (
    parseBrainSkillBundleDoc(documentPath) !== null ||
    parseGlobalSkillBundleDoc(documentPath) !== null
  );
}

interface FullscreenEntry {
  readonly key: string;
  readonly documentPath: string;
  readonly title: string;
  readonly detail: string;
  readonly openable: boolean;
}

function orphanEntry(orphan: OrphanEntry): FullscreenEntry {
  return {
    key: orphan.id,
    documentPath: orphan.path,
    title: orphan.title,
    detail: orphan.path,
    openable: true,
  };
}

function hubEntry(
  hub: KnownHubEntry,
): FullscreenEntry & { readonly count: number; readonly folder: boolean } {
  if (hub.kind === 'folder')
    return {
      key: `folder:${hub.target}`,
      documentPath: hub.path,
      title: hub.path,
      detail: hub.path,
      openable: true,
      count: hub.count,
      folder: true,
    };
  if (hub.kind === 'document')
    return {
      key: hub.id,
      documentPath: hub.path,
      title: hub.title,
      detail: hub.path,
      openable: true,
      count: hub.count,
      folder: false,
    };
  return {
    key: `missing:${hub.target}`,
    documentPath: hub.target,
    title: hub.target,
    detail: hub.target,
    openable: false,
    count: hub.count,
    folder: false,
  };
}

function HubEntryBody({ hub }: { hub: ReturnType<typeof hubEntry> }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 flex-1">
        <div className="truncate text-sm font-medium">
          {hub.folder ? (
            <Folder aria-hidden="true" className="me-1.5 inline size-3.5 align-[-2px] text-info" />
          ) : null}
          {hub.title}
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {hub.folder ? (
            <Trans>Folder</Trans>
          ) : hub.openable ? (
            hub.detail
          ) : (
            <Trans>Not written yet</Trans>
          )}
        </div>
      </div>
      <span className="rounded-md bg-muted px-2 py-1 text-xs font-mono text-muted-foreground">
        {hub.count}
      </span>
    </div>
  );
}

function useFullscreenSkillFilter({
  visibility,
  entries,
}: {
  visibility: FullscreenSkillVisibility;
  entries: readonly { documentPath: string }[];
}) {
  const scope = useBrainReadScope();
  const directoryScope = useSyncExternalStore(
    subscribeBrainDirectoryScope,
    brainDirectoryScope,
    brainDirectoryScope,
  );
  const enabled =
    visibility === 'hide-builtins' && entries.some((entry) => isSkillPath(entry.documentPath));
  const options = fullGraphReadOptions({ ...scope, directoryScope });
  const queryHash = hashKey(options.queryKey);
  const graph = useQuery({ ...options, enabled }, queryClient);
  const error = enabled ? graph.error : null;
  useCloudOfflineRetry(error, () => void graph.refetch(), directoryScope);
  const building = useLinkIndexBuilding(error, () => void graph.refetch());
  const ready = !enabled || graph.data !== undefined;
  const [lastFailure, setLastFailure] = useState<SkillReadFailure | null>(null);
  const failure: SkillReadFailure | null =
    !ready && graph.isError
      ? {
          queryHash,
          status: building ? 'building' : isCloudNetworkError(error) ? 'offline' : 'failed',
        }
      : null;
  if (
    failure !== null &&
    (lastFailure?.queryHash !== failure.queryHash || lastFailure.status !== failure.status)
  ) {
    setLastFailure(failure);
  } else if (lastFailure !== null && (ready || lastFailure.queryHash !== queryHash)) {
    setLastFailure(null);
  }
  const status: SkillReadStatus = ready
    ? 'ready'
    : (failure?.status ?? (lastFailure?.queryHash === queryHash ? lastFailure.status : 'loading'));
  const visibleSkills = new Set(
    graph.data === undefined
      ? []
      : filterGraphSkillNodes(graph.data, visibility).nodes.flatMap((node) =>
          node.kind === 'doc' ? [node.documentPath] : [],
        ),
  );
  const hiddenSkills = new Set(
    graph.data === undefined || graph.data.truncated === true
      ? []
      : graph.data.nodes.flatMap((node) =>
          node.kind === 'doc' && !visibleSkills.has(node.documentPath) ? [node.documentPath] : [],
        ),
  );
  return {
    includes: (entry: { documentPath: string }) =>
      !isSkillPath(entry.documentPath) ||
      (visibility === 'hide-builtins' && ready && !hiddenSkills.has(entry.documentPath)),
    isLoading: status === 'loading',
    queryHash,
    failureVersion: graph.errorUpdateCount,
    status,
    beginRetry: () => {
      void graph.refetch();
      return queryClient.getQueryState(options.queryKey)?.errorUpdateCount ?? 0;
    },
  };
}

function FullscreenSkillFailure({
  retrying,
  failureVersion,
  onRetry,
  onLeave,
}: {
  retrying: boolean;
  failureVersion: number;
  onRetry: () => void;
  onLeave: () => void;
}) {
  const { t } = useLingui();
  const stateRef = useRef<HTMLDivElement>(null);
  const leave = useEffectEvent(onLeave);
  useLayoutEffect(() => {
    const state = stateRef.current;
    return () => {
      if (state?.contains(document.activeElement)) leave();
    };
  }, []);
  return (
    <div ref={stateRef} className="mb-3 space-y-2">
      <PanelError key={failureVersion} role="alert">
        {t`Couldn't load skill pages. Try again or hide skill nodes.`}
      </PanelError>
      <Button
        variant="outline"
        size="sm"
        aria-disabled={retrying || undefined}
        aria-busy={retrying || undefined}
        className="aria-disabled:opacity-50"
        onClick={onRetry}
      >
        {retrying ? <Trans>Retrying</Trans> : <Trans>Try again</Trans>}
      </Button>
    </div>
  );
}

function FullscreenSkillStatus({
  skills,
  onFailureLeave,
}: {
  skills: ReturnType<typeof useFullscreenSkillFilter>;
  onFailureLeave: () => void;
}) {
  const [attempt, setAttempt] = useState<{ afterFailure: number | null; failures: number }>({
    afterFailure: null,
    failures: 0,
  });
  if (
    attempt.afterFailure !== null &&
    (skills.status === 'ready' || skills.failureVersion > attempt.afterFailure)
  ) {
    setAttempt({
      afterFailure: null,
      failures: attempt.failures + (skills.status === 'failed' ? 1 : 0),
    });
  }
  function retry() {
    if (attempt.afterFailure !== null) return;
    setAttempt({ ...attempt, afterFailure: skills.beginRetry() });
  }
  if (skills.status === 'ready') return null;
  if (skills.status === 'building') {
    return (
      <PanelEmpty role="status" className="mb-3 flex items-center gap-2">
        <Spinner aria-hidden="true" className="size-3.5" />
        <Trans>Preparing links</Trans>
      </PanelEmpty>
    );
  }
  if (skills.status === 'offline') {
    return (
      <PanelError role="status" className="mb-3">
        {cloudUnavailableOfflineCopy()}
      </PanelError>
    );
  }
  if (skills.status !== 'failed') return null;
  return (
    <FullscreenSkillFailure
      retrying={attempt.afterFailure !== null}
      failureVersion={attempt.failures}
      onRetry={retry}
      onLeave={onFailureLeave}
    />
  );
}

function fullscreenModeLabel(mode: FullscreenGraphMode): string {
  if (mode === 'explore') return t`Explore`;
  if (mode === 'orphans') return t`Orphans`;
  return t`Hubs`;
}

function orphanModeLabel(mode: OrphanMode): string {
  if (mode === 'incoming') return t`No Incoming`;
  if (mode === 'outgoing') return t`No Outgoing`;
  return t`Both`;
}

function getOrphanDescription(mode: OrphanMode): string {
  if (mode === 'incoming') {
    return t`Brain-level pages with no incoming graph edges.`;
  }
  if (mode === 'outgoing') {
    return t`Brain-level pages with no outgoing graph edges.`;
  }
  return t`Brain-level pages with neither incoming nor outgoing graph edges.`;
}

function getOrphanEmptyState(mode: OrphanMode): string {
  if (mode === 'incoming') {
    return t`No pages are missing incoming graph links.`;
  }
  if (mode === 'outgoing') {
    return t`No pages are missing outgoing graph links.`;
  }
  return t`No disconnected pages. Pages appear here only when they have no incoming and no outgoing graph edges.`;
}

function FullscreenOrphansView({
  mode,
  onModeChange,
  onOpenDoc,
  skillVisibility,
  onFailureLeave,
}: {
  mode: OrphanMode;
  onModeChange: (mode: OrphanMode) => void;
  onOpenDoc: (documentPath: string) => void;
  skillVisibility: FullscreenSkillVisibility;
  onFailureLeave: () => void;
}) {
  const { t } = useLingui();
  const list = useResourceQuery(orphansResource, {}, mode);
  const entries = (list.data?.items ?? []).map(orphanEntry);
  const skills = useFullscreenSkillFilter({ visibility: skillVisibility, entries });
  const orphans = entries.filter(skills.includes);
  const isLoading = list.isLoading || skills.isLoading;
  const error = list.error;
  const refetch = () => void list.refetch();
  useCloudOfflineRetry(error, refetch);
  const building = useLinkIndexBuilding(error, refetch);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border/60 px-4 py-3">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
          <div className="space-y-1">
            <p className="text-sm font-medium">
              <Trans>Brain-level disconnected pages</Trans>
            </p>
            <p className="text-xs text-muted-foreground">{getOrphanDescription(mode)}</p>
          </div>
          <ToggleGroup
            size="sm"
            variant="outline"
            value={[mode]}
            aria-label={t`Orphan mode`}
            onValueChange={([value]) => {
              if (isOrphanMode(value)) {
                onModeChange(value);
              }
            }}
          >
            {ORPHAN_MODES.map((value) => (
              <ToggleGroupItem key={value} value={value}>
                {orphanModeLabel(value)}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </div>
      </div>
      <PanelBody aria-busy={isLoading}>
        {error === null ? (
          <FullscreenSkillStatus
            key={skills.queryHash}
            skills={skills}
            onFailureLeave={onFailureLeave}
          />
        ) : null}
        {building ? (
          <PanelEmpty role="status" className="flex items-center gap-2">
            <Spinner aria-hidden="true" className="size-3.5" />
            <Trans>Preparing links</Trans>
          </PanelEmpty>
        ) : error ? (
          <PanelError>{cloudLoadErrorMessage(error, t`Failed to load orphan pages`)}</PanelError>
        ) : orphans.length === 0 && !isLoading && skills.status === 'ready' ? (
          <PanelEmpty>
            {list.data?.items.length ? <Trans>No results</Trans> : getOrphanEmptyState(mode)}
          </PanelEmpty>
        ) : (
          <div className="flex flex-col gap-2">
            {orphans.map((entry) => (
              <Button
                key={entry.key}
                type="button"
                variant="outline"
                className={FULLSCREEN_ENTRY_CLASS_NAME}
                onClick={() => onOpenDoc(entry.documentPath)}
              >
                <div className="truncate text-sm font-medium">{entry.title}</div>
                <div className="truncate text-xs text-muted-foreground">{entry.detail}</div>
              </Button>
            ))}
          </div>
        )}
      </PanelBody>
    </div>
  );
}

function FullscreenHubsView({
  onOpenDoc,
  skillVisibility,
  onFailureLeave,
}: {
  onOpenDoc: (documentPath: string) => void;
  skillVisibility: FullscreenSkillVisibility;
  onFailureLeave: () => void;
}) {
  const { t } = useLingui();
  const list = useResourceQuery(hubsResource, {}, FULLSCREEN_HUB_LIMIT);
  const entries = knownRows(list.data?.items ?? []).map(hubEntry);
  const skills = useFullscreenSkillFilter({ visibility: skillVisibility, entries });
  const hubs = entries.filter(skills.includes);
  const isLoading = list.isLoading || skills.isLoading;
  const error = list.error;
  const refetch = () => void list.refetch();
  useCloudOfflineRetry(error, refetch);
  const building = useLinkIndexBuilding(error, refetch);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="border-b border-border/60 px-4 py-3">
        <div className="space-y-1">
          <p className="text-sm font-medium">
            <Trans>Top linked pages and folders</Trans>
          </p>
          <p className="text-xs text-muted-foreground">
            <Trans>
              Pages and folders ordered by inbound link count, including pages not written yet, up
              to {FULLSCREEN_HUB_LIMIT} results.
            </Trans>
          </p>
        </div>
      </div>
      <PanelBody aria-busy={isLoading}>
        {error === null ? (
          <FullscreenSkillStatus
            key={skills.queryHash}
            skills={skills}
            onFailureLeave={onFailureLeave}
          />
        ) : null}
        {building ? (
          <PanelEmpty role="status" className="flex items-center gap-2">
            <Spinner aria-hidden="true" className="size-3.5" />
            <Trans>Preparing links</Trans>
          </PanelEmpty>
        ) : error ? (
          <PanelError>{cloudLoadErrorMessage(error, t`Failed to load hub pages`)}</PanelError>
        ) : hubs.length === 0 && !isLoading && skills.status === 'ready' ? (
          <PanelEmpty>
            {list.data?.items.length ? (
              <Trans>No results</Trans>
            ) : (
              <Trans>
                No hub pages yet. Hubs appear once pages accumulate inbound graph links.
              </Trans>
            )}
          </PanelEmpty>
        ) : (
          <div className="flex flex-col gap-2">
            {hubs.map((hub) =>
              hub.openable ? (
                <Button
                  key={hub.key}
                  type="button"
                  variant="outline"
                  className={FULLSCREEN_ENTRY_CLASS_NAME}
                  onClick={() => onOpenDoc(hub.documentPath)}
                >
                  <HubEntryBody hub={hub} />
                </Button>
              ) : (
                <div
                  key={hub.key}
                  className={cn(
                    FULLSCREEN_ENTRY_BASE_CLASS_NAME,
                    'rounded-md border border-dashed',
                  )}
                >
                  <HubEntryBody hub={hub} />
                </div>
              ),
            )}
          </div>
        )}
      </PanelBody>
    </div>
  );
}

export function GraphPanel({
  activePath,
  onDestinationRequested,
}: {
  activePath: string;
  onDestinationRequested?: (documentPath: string, onComplete?: () => void) => void;
}) {
  const { t } = useLingui();
  const graphPalette = useGraphPalette();
  const {
    addPage,
    documentIndex,
    folderPaths,
    listed: pageListed,
    loading: pageListLoading,
    pages,
    pagesBySlug,
    pagesByBasename,
    refetch: refetchPageList,
  } = usePageList();
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  const [isExpanded, setIsExpanded] = useState(false);
  const panelRef = useRef<HTMLElement>(null);
  const expandButtonRef = useRef<HTMLButtonElement>(null);
  const selectionActionRef = useRef<HTMLButtonElement>(null);
  const selectionLabelId = useId();
  const selectionHintId = useId();
  const [fullscreenMode, setFullscreenMode] = useState<FullscreenGraphMode>('explore');
  const [orphanMode, setOrphanMode] = useState<OrphanMode>('both');
  const [selectedNode, setSelectedNode] = useState<GraphNodeSelection | null>(null);
  const [selectionSourcePath, setSelectionSourcePath] = useState(activePath);
  const [pendingOpenPath, setPendingOpenPath] = useState<string | null>(null);
  if (selectionSourcePath !== activePath) {
    setSelectionSourcePath(activePath);
    if (pendingOpenPath !== activePath) {
      setSelectedNode(null);
      setPendingOpenPath(null);
    }
  }
  const [creating, setCreating] = useState<ReadonlySet<string>>(new Set());
  const createInFlight = useRef(new Set<string>());
  const selectionEpoch = useRef<{
    isExpanded: boolean;
    selectedNode: GraphNodeSelection | null;
  } | null>(null);
  useLayoutEffect(() => {
    selectionEpoch.current = { isExpanded, selectedNode };
    return () => {
      selectionEpoch.current = null;
    };
  }, [isExpanded, selectedNode]);
  const [stats, setStats] = useState<{ nodes: number; links: number } | null>(null);
  const [clusters, setClusters] = useState<string[]>([]);
  const graphChoice = { setting: t`Graph nodes`, completionNotice: 'feature' } as const;
  const [showUrlNodesDocked, setShowUrlNodesDocked] = useDeviceChoice(
    'graph.urlNodesDocked',
    graphChoice,
  );
  const [showUrlNodesFull, setShowUrlNodesFull] = useDeviceChoice(
    'graph.urlNodesFullscreen',
    graphChoice,
  );
  const [showSkillsFull, setShowSkillsFull] = useDeviceChoice(
    'graph.skillNodesFullscreen',
    graphChoice,
  );
  const nodeCount = stats?.nodes ?? 0;
  const linkCount = stats?.links ?? 0;

  const selectedNodeIntent =
    selectedNode?.kind === 'doc'
      ? serverDisplayIntent(selectedNode, { listed: !pageListLoading && pageListed, pages }, () =>
          !pageListLoading && pageListed
            ? resolveTargetNavigationIntent(selectedNode.documentPath, {
                pages,
                folderPaths,
                pagesBySlug,
                pagesByBasename,
              })
            : { displayState: 'doc' as const, hashPath: selectedNode.documentPath, hash: null },
        )
      : null;
  const selectedDocDisplayState = selectedNodeIntent?.displayState ?? 'doc';
  const selectedNodeId =
    selectedNode?.kind === 'doc' && selectedNode.linkKind === 'missing_document'
      ? (resolveName(pages, selectedNode.documentPath) ?? selectedNode.id)
      : (selectedNode?.id ?? null);
  const selectedSkill = selectedNode?.kind === 'doc' && isSkillPath(selectedNode.documentPath);

  const focusGraphControl = () => {
    if (
      document.activeElement === document.body ||
      panelRef.current?.contains(document.activeElement)
    ) {
      expandButtonRef.current?.focus();
    }
  };
  const clearSelection = () => {
    setSelectedNode(null);
    focusGraphControl();
  };
  const collapseGraph = () => {
    setSelectedNode(null);
    setIsExpanded(false);
  };
  const onGraphEscape = useEffectEvent((e: KeyboardEvent) => {
    if (e.key !== 'Escape') return;
    if (isOverlayLayerOpen()) return;
    if (!isExpanded && !panelRef.current?.contains(document.activeElement)) return;
    e.preventDefault();
    e.stopPropagation();
    collapseGraph();
    focusGraphControl();
  });
  useEffect(() => {
    if (!isExpanded && selectedNode === null) return;
    const onKeyDown = (event: KeyboardEvent) => onGraphEscape(event);
    window.addEventListener('keydown', onKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onKeyDown, { capture: true });
  }, [isExpanded, selectedNode]);

  useLayoutEffect(() => {
    if (!isExpanded && selectedNode !== null) selectionActionRef.current?.focus();
  }, [isExpanded, selectedNode]);

  const activeMode = isExpanded ? fullscreenMode : 'explore';
  useEffect(() => {
    if (activeMode !== 'explore' && selectedNode !== null) {
      setSelectedNode(null);
    }
  }, [activeMode, selectedNode]);

  const showUrlNodes = isExpanded ? showUrlNodesFull : showUrlNodesDocked;
  const fullscreenSkillVisibility: FullscreenSkillVisibility = showSkillsFull
    ? 'hide-builtins'
    : 'none';
  const skillVisibility: GraphSkillVisibility = isExpanded ? fullscreenSkillVisibility : 'all';
  const setShowUrlNodes = isExpanded ? setShowUrlNodesFull : setShowUrlNodesDocked;
  const hashForSelectedNode = (
    selection: Parameters<typeof getHashForGraphDocSelection>[1],
  ): string | null =>
    selectedNodeIntent?.hash ?? getHashForGraphDocSelection(documentIndex, selection);
  const revealDocument = (documentPath: string) => {
    const complete = () => {
      setPendingOpenPath(null);
      collapseGraph();
      focusGraphControl();
    };
    if (onDestinationRequested) {
      onDestinationRequested(documentPath, complete);
    } else {
      complete();
    }
  };
  const openFullscreenDoc = (
    documentPath: string,
    hash: string | null = hashFromDocOrArtifactName(documentPath),
  ) => {
    if (hash === null) return;
    if (onDestinationRequested) setPendingOpenPath(documentPath);
    revealDocument(documentPath);
    pushRoute(hash);
  };
  const openSelectedNode = async (
    documentPath: string,
    selection: Parameters<typeof getHashForGraphDocSelection>[1],
    createFirst = false,
  ) => {
    if (createFirst) {
      const target = selectedNodeIntent?.hashPath ?? documentPath;
      if (createInFlight.current.has(target)) return;
      createInFlight.current.add(target);
      setCreating(new Set(createInFlight.current));
      const epoch = selectionEpoch.current;
      const created = await createPageFromSeedAndUpdate(
        { initialDir: '', suggestedName: target },
        { addPage },
      )
        .then(
          ({ path }) => path,
          (err: unknown) => {
            showCreatePageFailure(err);
            if (
              err instanceof CreatePageFailure &&
              (err.error.kind === 'unconfirmed' ||
                (err.error.kind === 'http' && err.error.status === 409))
            ) {
              refetchPageList();
            }
            return null;
          },
        )
        .finally(() => {
          createInFlight.current.delete(target);
          setCreating(new Set(createInFlight.current));
        });
      if (created === null || selectionEpoch.current !== epoch) return;
      openFullscreenDoc(created, hashFromDocPath(created, selection.anchor));
      return;
    }
    openFullscreenDoc(selectedNodeIntent?.hashPath ?? documentPath, hashForSelectedNode(selection));
  };
  const selectedNodeCreating =
    selectedNode?.kind === 'doc' &&
    creating.has(selectedNodeIntent?.hashPath ?? selectedNode.documentPath);
  const selectedNodeState =
    selectedNode === null
      ? null
      : selectedNode.kind === 'doc' && selectedDocDisplayState === 'missing'
        ? {
            eyebrow: t`Broken link`,
            description: t`Create this page, then open it in the editor.`,
            Icon: AlertTriangle,
            actionLabel: t`Create page`,
            secondaryLabel: selectedNode.documentPath,
            onAction: (open: typeof openSelectedNode) =>
              open(selectedNode.documentPath, selectedNode, true),
          }
        : selectedNode.kind === 'doc' && selectedDocDisplayState === 'folder'
          ? {
              eyebrow: t`Folder`,
              description: t`Open folder overview`,
              Icon: ArrowUpRight,
              actionLabel: t`Open`,
              secondaryLabel: selectedNode.documentPath,
              onAction: (open: typeof openSelectedNode) =>
                open(selectedNode.documentPath, selectedNode),
            }
          : selectedNode.kind === 'doc' &&
              selectedNode.documentPath === activePath &&
              selectedNode.documentPath !== pendingOpenPath
            ? {
                eyebrow: t`Already open`,
                description: null,
                Icon: CheckCircle2,
                actionLabel: t`Back to document view`,
                secondaryLabel: selectedNode.documentPath,
                onAction: (_open: typeof openSelectedNode, reveal: typeof revealDocument) =>
                  reveal(selectedNode.documentPath),
              }
            : selectedNode.kind === 'doc'
              ? {
                  eyebrow: t`Selected in graph`,
                  description: isExpanded
                    ? t`Open this document in the editor and collapse the graph.`
                    : t`Open page`,
                  Icon: ArrowUpRight,
                  actionLabel: t`Open`,
                  secondaryLabel: selectedNode.documentPath,
                  onAction: (open: typeof openSelectedNode) =>
                    open(selectedNode.documentPath, selectedNode),
                }
              : {
                  eyebrow: t`Selected in graph`,
                  description: isShownBrainFileAddress(selectedNode.url)
                    ? t`Open this file in its default app, or show it in its folder.`
                    : t`Open this link in a new tab or window.`,
                  Icon: ArrowUpRight,
                  actionLabel: t`Open link`,
                  secondaryLabel: selectedNode.url,
                  onAction: () => openWebNode(selectedNode.url, true),
                };
  const opensFile =
    selectedNode?.kind === 'external' &&
    isShownBrainFileAddress(selectedNode.url) &&
    !selectedNodeCreating;
  const selectedNodeDescription =
    selectedNodeState === null
      ? null
      : selectedNodeCreating
        ? t`Creating page`
        : selectedNodeState.description;

  return (
    <Panel
      ref={panelRef}
      className={isExpanded ? 'fixed inset-0 z-50 overflow-hidden bg-background' : undefined}
    >
      <PanelHeader
        data-electron-drag={isExpanded && isElectronHost ? '' : undefined}
        className={cn(
          isExpanded
            ? 'mt-2 h-12 gap-3 py-0 pl-[var(--ok-titlebar-reserve-left,1rem)]'
            : 'flex-wrap gap-3',
          isExpanded && isElectronHost && '[-webkit-app-region:drag]',
        )}
      >
        <div
          /**
           * The fullscreen chrome row reserves the macOS traffic-light footprint via
           * `--ok-titlebar-reserve-left` (precedent #titlebar-reserve-for-overlays).
           */
          data-slot="graph-title-cluster"
          className={cn(
            'flex min-w-0 items-center gap-1.5',
            isExpanded && 'ml-4 max-sm:pointer-coarse:mx-0',
          )}
        >
          <PanelTitle>
            <Trans>Graph</Trans>
          </PanelTitle>
          {activeMode === 'explore' && stats ? (
            <div className={cn('flex items-center gap-0.5', isExpanded && 'max-sm:hidden')}>
              <PanelCount>
                <Plural value={nodeCount} one="# node" other="# nodes" />
              </PanelCount>
              <PanelCount>
                <Plural value={linkCount} one="# link" other="# links" />
              </PanelCount>
            </div>
          ) : null}
        </div>
        <div
          data-slot="graph-controls"
          className={cn(
            'ml-auto flex items-center gap-2',
            isExpanded && isElectronHost && '[&>*]:[-webkit-app-region:no-drag]',
          )}
        >
          {isExpanded ? (
            <ToggleGroup
              size="sm"
              variant="outline"
              value={[fullscreenMode]}
              aria-label={t`Expanded graph mode`}
              onValueChange={([value]) => {
                if (value === 'explore' || value === 'orphans' || value === 'hubs') {
                  setFullscreenMode(value);
                }
              }}
            >
              {(['explore', 'orphans', 'hubs'] as const).map((value) => (
                <ToggleGroupItem key={value} value={value}>
                  {fullscreenModeLabel(value)}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          ) : null}
          <div className="flex items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-foreground hover:bg-accent"
                    aria-label={
                      showUrlNodes ? t`Hide external URL nodes` : t`Show external URL nodes`
                    }
                    aria-pressed={showUrlNodes}
                    onClick={() => setShowUrlNodes(!showUrlNodes)}
                  />
                }
              >
                <Globe
                  className={
                    showUrlNodes
                      ? 'size-4 text-sidebar-accent-foreground'
                      : 'size-4 text-muted-foreground'
                  }
                />
              </TooltipTrigger>
              <TooltipContent
                side="bottom"
                sideOffset={8}
                className={isExpanded ? 'z-[9999]' : undefined}
              >
                {showUrlNodes ? (
                  <Trans>Hide external URL nodes</Trans>
                ) : (
                  <Trans>Show external URL nodes</Trans>
                )}
              </TooltipContent>
            </Tooltip>
            {isExpanded ? (
              <Tooltip>
                <TooltipTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      className="text-muted-foreground hover:text-foreground hover:bg-accent"
                      aria-label={showSkillsFull ? t`Hide skill nodes` : t`Show skill nodes`}
                      aria-pressed={showSkillsFull}
                      onClick={() => {
                        if (showSkillsFull && selectedSkill) setSelectedNode(null);
                        setShowSkillsFull(!showSkillsFull);
                      }}
                    />
                  }
                >
                  <Hexagon
                    className={
                      showSkillsFull
                        ? 'size-4 text-sidebar-accent-foreground'
                        : 'size-4 text-muted-foreground'
                    }
                  />
                </TooltipTrigger>
                <TooltipContent side="bottom" sideOffset={8} className="z-[9999]">
                  {showSkillsFull ? (
                    <Trans>Hide skill nodes</Trans>
                  ) : (
                    <Trans>Show skill nodes</Trans>
                  )}
                </TooltipContent>
              </Tooltip>
            ) : null}
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    className="text-muted-foreground hover:text-foreground hover:bg-accent"
                    aria-label={isExpanded ? t`Collapse graph` : t`Expand graph`}
                    ref={expandButtonRef}
                    onClick={() => {
                      if (isExpanded) collapseGraph();
                      else setIsExpanded(true);
                    }}
                  />
                }
              >
                {isExpanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}
              </TooltipTrigger>
              <TooltipContent
                side="bottom"
                sideOffset={8}
                className={isExpanded ? 'z-[9999]' : undefined}
              >
                {isExpanded ? <Trans>Collapse</Trans> : <Trans>Expand graph</Trans>}
              </TooltipContent>
            </Tooltip>
          </div>
        </div>
      </PanelHeader>
      {activeMode === 'explore' ? (
        <div className="relative flex min-h-0 flex-1 flex-col">
          <GraphView
            activePath={activePath}
            selectedNodeId={selectedNodeId}
            isExpanded={isExpanded}
            showUrlNodes={showUrlNodes}
            skillVisibility={skillVisibility}
            className="h-full min-h-0"
            docClickBehavior={isExpanded ? 'select' : 'navigate'}
            onSelectNode={(node) => {
              setPendingOpenPath(null);
              if (!isExpanded && selectedNode?.id === node.id) {
                requestAnimationFrame(() => {
                  const epoch = selectionEpoch.current;
                  if (epoch !== null && !epoch.isExpanded && epoch.selectedNode?.id === node.id) {
                    selectionActionRef.current?.focus();
                  }
                });
              }
              setSelectedNode((current) => (current?.id === node.id ? current : node));
            }}
            onDestinationRequested={onDestinationRequested}
            onBackgroundClick={() => setSelectedNode(null)}
            onActivateSelection={
              isExpanded && selectedNodeState !== null && !selectedNodeCreating
                ? () => selectedNodeState.onAction(openSelectedNode, revealDocument)
                : undefined
            }
            onStatsChange={(nodes, links, loading) => {
              if (loading) {
                setStats(null);
                return;
              }
              setStats((current) =>
                current?.nodes === nodes && current.links === links ? current : { nodes, links },
              );
            }}
            onClustersChange={setClusters}
            palette={graphPalette}
          />
          <GraphLegend
            clusters={clusters}
            clusterPalette={graphPalette.clusters}
            variant={isExpanded ? 'fullscreen' : 'docked'}
          />
          {activeMode === 'explore' && selectedNode !== null && selectedNodeState ? (
            <div
              className={cn(
                'pointer-events-none absolute z-10 flex justify-center',
                isExpanded ? 'inset-x-4 top-4' : 'inset-x-3 bottom-3',
              )}
            >
              <section
                role={isExpanded ? 'status' : 'group'}
                aria-label={t`Selected graph item`}
                className={cn(
                  'pointer-events-auto w-full rounded-xl border border-border/70 bg-background/95 text-sm shadow-lg backdrop-blur supports-[backdrop-filter]:bg-background/85',
                  isExpanded
                    ? 'flex max-w-2xl items-center gap-3 px-4 py-3'
                    : 'grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-2 gap-y-3 p-3',
                )}
              >
                <selectedNodeState.Icon
                  className={cn('size-4 shrink-0 text-primary', !isExpanded && 'mt-0.5')}
                  aria-hidden="true"
                />
                <div className="min-w-0 flex-1">
                  <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                    {selectedNodeState.eyebrow}
                  </div>
                  <div className="truncate font-medium text-foreground">{selectedNode.label}</div>
                  <div
                    id={selectionLabelId}
                    className={isExpanded ? 'truncate text-xs text-muted-foreground' : 'sr-only'}
                  >
                    {selectedNodeState.secondaryLabel}
                  </div>
                  {selectedNodeDescription !== null ? (
                    <div
                      id={selectionHintId}
                      role={isExpanded ? undefined : 'status'}
                      className="text-xs text-muted-foreground"
                    >
                      {selectedNodeDescription}
                    </div>
                  ) : null}
                </div>
                {!isExpanded ? (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t`Dismiss`}
                    className="-me-1 -mt-1 text-muted-foreground"
                    onClick={clearSelection}
                  >
                    <X aria-hidden="true" className="size-4" />
                  </Button>
                ) : null}
                <Button
                  ref={selectionActionRef}
                  size="sm"
                  className={cn(
                    'shrink-0 aria-disabled:opacity-50',
                    !isExpanded && 'col-start-2 col-end-4 justify-self-start',
                  )}
                  aria-disabled={selectedNodeCreating || undefined}
                  aria-busy={selectedNodeCreating || undefined}
                  aria-describedby={
                    [isExpanded ? null : selectionLabelId, opensFile ? selectionHintId : null]
                      .filter((id) => id !== null)
                      .join(' ') || undefined
                  }
                  onClick={() => {
                    if (selectedNodeCreating) return;
                    selectedNodeState.onAction(openSelectedNode, revealDocument);
                  }}
                >
                  {selectedNodeCreating ? (
                    <Spinner data-icon="inline-start" aria-hidden="true" />
                  ) : null}
                  {selectedNodeState.actionLabel}
                </Button>
              </section>
            </div>
          ) : null}
        </div>
      ) : null}
      {isExpanded && activeMode === 'orphans' ? (
        <FullscreenOrphansView
          mode={orphanMode}
          onModeChange={setOrphanMode}
          onOpenDoc={openFullscreenDoc}
          skillVisibility={fullscreenSkillVisibility}
          onFailureLeave={() => expandButtonRef.current?.focus()}
        />
      ) : null}
      {isExpanded && activeMode === 'hubs' ? (
        <FullscreenHubsView
          onOpenDoc={openFullscreenDoc}
          skillVisibility={fullscreenSkillVisibility}
          onFailureLeave={() => expandButtonRef.current?.focus()}
        />
      ) : null}
    </Panel>
  );
}
