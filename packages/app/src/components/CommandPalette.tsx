import { useOpenSettings } from '@/lib/use-settings-route';

// oxlint-disable ok/no-physical-direction-utility -- pre-rule backlog — physical margin/padding/inset utilities predate the rule; drain by swapping ml/mr → ms/me, pl/pr → ps/pe, left/right → start/end, then deleting this line. See https://github.com/inkeep/open-knowledge/blob/main/lint-plugins/ok-rules/README.md#no-physical-direction-utility

import type { CommentMentionCandidate } from '@inkeep/openknowledge-core/comments-api';
import { isTextDocumentName } from '@inkeep/openknowledge-core/constants/upload';
import type { HandoffTarget, InstallState } from '@inkeep/openknowledge-core/handoff';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  type PublicApiErrorClassification,
  type PublicApiErrorKind,
  readSearchRefused,
  readSearchUnavailable,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { brainSearchBasename } from '@inkeep/openknowledge-core/search/brain-search';
import type { RecentBrainEntry } from '@inkeep/openknowledge-core/shell-bridge';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { Trans, useLingui } from '@lingui/react/macro';
import { AtSign, Brain, Check, FileText, Hash, MessageSquare } from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  Suspense,
  use,
  useDeferredValue,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useCommentsAvailable } from '@/comments/provider';
import { ChunkFailureFallback } from '@/components/ChunkFailureFallback';
import {
  CommandPaletteBrainMentionResults,
  CommandPaletteTagList,
  usePaletteBrainTags,
} from '@/components/CommandPaletteBrainFilterResults';
import {
  CommandPaletteBrainDiscoveryStatus,
  CommandPaletteBrainResults,
} from '@/components/CommandPaletteBrainResults';
import { CommandPaletteCommentResults } from '@/components/CommandPaletteCommentResults';
import {
  CommandPaletteBrainBadge,
  CommandPaletteQueryBadge,
} from '@/components/CommandPaletteFilterBadge';
import { PaletteFilterChip } from '@/components/CommandPaletteFilterChip';
import { HighlightedText } from '@/components/CommandPaletteHighlightedText';
import { CommandPaletteMentionResults } from '@/components/CommandPaletteMentionResults';
import { CommandPaletteBrainPickGroup } from '@/components/CommandPaletteScopeGroups';
import {
  brainContextualTargetKind,
  PALETTE_COMMANDS,
  type PaletteCommandContext,
  type PaletteCommandGroup,
} from '@/components/command-palette-commands';
import {
  brainsInScope,
  COMMENT_QUERY_PREFIX,
  type PaletteBrainScope,
  parseCommentPaletteQuery,
  splitPaletteQuery,
  typedTagPick,
} from '@/components/command-palette-filters';
import {
  activateFocusedControlOnEnter,
  backspaceAtInputStart,
  keepCaretKeysInInput,
} from '@/components/command-palette-keyboard';
import {
  MENTION_QUERY_PREFIX,
  parseMentionPaletteQuery,
} from '@/components/command-palette-mention-search';
import {
  filterOmnibarRecents,
  loadOmnibarRecents,
  makeOmnibarRecentKey,
  type OmnibarRecentEntry,
  rememberOmnibarRecent,
  saveOmnibarRecents,
} from '@/components/command-palette-recents';
import {
  type BrainEntry,
  type BrainSearchEntry,
  brainSearchQuery,
  buildWorkspaceEntries,
  COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS,
  COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS,
  COMMAND_PALETTE_SEARCH_TIMEOUT_MS,
  COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS,
  COMMAND_PALETTE_SEARCH_WARMING_POLL_MS,
  classifyOmnibarSearchHint,
  documentEntryHash,
  fetchBrainSearchEntries,
  type OmnibarSearchHintMode,
  type PaletteSearchStatus,
  rankRows,
  SEARCH_DISABLED_MESSAGE,
  SEARCH_HINT_REPLACES_EMPTY_ROW,
  SEARCH_REFUSAL_MESSAGE,
  type SearchStopStatus,
  searchRefusalHint,
  searchStopStatus,
  searchWorkspaceEntries,
} from '@/components/command-palette-search';
import {
  fetchDocsForTag,
  fetchTagsList,
  filterTagDocs,
  parseTagPaletteQuery,
  TAG_QUERY_PREFIX,
  type TagDocEntry,
} from '@/components/command-palette-tag-search';
import { FeedbackFormDialog } from '@/components/FeedbackFormDialog';
import { FileEntryIcon } from '@/components/file-entry-icon';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { NewItemDialog } from '@/components/NewItemDialog';
import { createDirForNavigationTarget } from '@/components/navigation-targets';
import { OutdatedServerRestart } from '@/components/OutdatedServerRestart';
import { usePageList } from '@/components/PageListContext';
import { PaletteBrainSwitchContext } from '@/components/palette-brain-switch';
import { PaletteSettingsContext } from '@/components/palette-settings';
import { ReportBugDialog } from '@/components/ReportBugDialog';
import { UserText } from '@/components/UserText';
import {
  CommandDialog,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
  useSelectFirstItemOn,
} from '@/components/ui/command';
import { Kbd } from '@/components/ui/kbd';
import { Spinner } from '@/components/ui/spinner';
import { usePaletteBadges } from '@/components/use-palette-badges';
import { useSettledBrainsSearch } from '@/components/use-settled-brains-search';
import { useDocumentContext, useOpenBlobRunner } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import type { TagSummaryEntry } from '@/editor/extensions/tag-suggestion';
import {
  mentionPeopleAvailable,
  subscribeMentionPeopleAvailability,
} from '@/editor/mentions/mention-discovery';
import { useCreateBlankSkill } from '@/hooks/use-create-blank-skill';
import { useIsEmbedded } from '@/hooks/use-is-embedded';
import { useHostsAgentChats } from '@/lib/acp/agent-host';
import { pushRoute } from '@/lib/app-route';
import { BrainApiUnavailableError } from '@/lib/brain-api-support';
import { useHasLinkGraph, useHasLocalFs, useServerServesSearch } from '@/lib/brain-capabilities';
import { useBrainOpenState } from '@/lib/brain-open-store';
import { type ShownBrain, useShownBrain } from '@/lib/brain-scope';
import { useBugReport } from '@/lib/bug-report-capture';
import {
  BRAIN_SETUP_UNAVAILABLE_MESSAGE,
  cloudUnavailableOfflineCopy,
} from '@/lib/cloud-connection-copy';
import { isCloudNetworkError } from '@/lib/cloud-network-error';
import type { OkDesktopBridge, OkMenuAction } from '@/lib/desktop-bridge-types';
import {
  hashFromAssetPath,
  hashFromDocPath,
  hashFromFolderPath,
  hashFromListedDoc,
  hashFromThreadId,
  urlHasLeftScopedBrain,
} from '@/lib/doc-hash';
import { useStoreOwnsDocIdentity } from '@/lib/doc-identity-capability-store';
import { normalizeDocNameInput } from '@/lib/doc-paths';
import { runWithToast as runWithToastBase } from '@/lib/error-state';
import { openExternalUrl as openExternalUrlViaHost } from '@/lib/external-link';
import { useFileOpsCapabilities, useFileOpsWaitForSetup } from '@/lib/file-ops-capability-store';
import { isTargetOfferedOnHost, VISIBLE_TARGETS } from '@/lib/handoff/targets';
import {
  formatShortcut,
  formatShortcutLabel,
  matchesKeyboardShortcut,
} from '@/lib/keyboard-shortcuts';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { useNativeMenuSnapshot } from '@/lib/native-menu-snapshot';
import { isOverlayLayerOpen } from '@/lib/overlay-layers';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { revealEditor } from '@/lib/reveal-editor';
import { physicalSide, useChatHistorySide } from '@/lib/sidebar-side-store';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { useSyncedFolderActive } from '@/lib/synced-folder';
import { useBrain } from '@/lib/use-brain';
import { useCloudOfflineRetry } from '@/lib/use-cloud-offline-retry';
import { useDocumentDirection } from '@/lib/use-document-direction';
import { cn } from '@/lib/utils.ts';
import { useViewMenuState } from '@/lib/view-menu-state-store';
import { isSettingsSearchQuery } from '@/settings/search/settings-search-match';
import { buildHandoffInput, useHandoffDispatch } from './handoff/useHandoffDispatch';
import { useInstalledAgents } from './handoff/useInstalledAgents';
import { RecentItemContextMenu, RecentRemoveButton } from './recent-remove-controls';

const BugReportHistoryDialog = lazyWithPreload(() => import('@/components/BugReportHistoryDialog'));

const COMMAND_PALETTE_SEARCH_RETRYABLE_FAILURES: ReadonlySet<PublicApiErrorKind> = new Set([
  'timeout',
  'network',
  'unavailable',
  'internal',
  'malformed-response',
]);

function nextTagOfflineError(previous: unknown, error: unknown): unknown {
  if (isCloudNetworkError(error)) return error;
  const failure = classifyPublicApiError(error);
  return failure.source === 'transport' && failure.kind === 'timeout' ? previous : null;
}

function searchFailureClears(
  { kind, status, source }: PublicApiErrorClassification,
  serverWaitMs: number | undefined,
): boolean {
  if (!COMMAND_PALETTE_SEARCH_RETRYABLE_FAILURES.has(kind)) return false;
  if (status === 503 && source === 'api') return serverWaitMs !== undefined;
  return status === undefined || status === 408 || status >= 500;
}

export const runWithToast = (
  fn: () => Promise<void>,
  fallback: string,
  toastApi?: { error(msg: string): void },
): Promise<void> => runWithToastBase(fn, fallback, toastApi, 'CommandPalette');

interface CommandPaletteProps {
  bridge?: OkDesktopBridge | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

function openFromPalette(hash: string): void {
  if (urlHasLeftScopedBrain()) return;
  revealEditor();
  pushRoute(hash);
}

function looksLikePagePath(path: string): boolean {
  const leaf = brainSearchBasename(path);
  return leaf.lastIndexOf('.') <= 0 || normalizeDocNameInput(leaf) !== leaf;
}

export function NavigationItem({
  entry,
  query = '',
  onSelect,
  disabled = false,
}: {
  entry: BrainEntry | BrainSearchEntry | OmnibarRecentEntry;
  query?: string;
  onSelect: () => void;
  disabled?: boolean;
}) {
  const name = entry.path.split('/').pop() ?? entry.path;
  const contentTitle =
    'title' in entry && entry.title && entry.title !== entry.name && entry.title !== name
      ? entry.title
      : undefined;
  const title = contentTitle ?? escapeNameForDisplay(name);
  const shownPath = escapeNameForDisplay(entry.path);
  const snippet = 'snippet' in entry ? entry.snippet : undefined;
  const docExt = 'docExt' in entry ? entry.docExt : undefined;
  const bodyIndexed = 'bodyIndexed' in entry ? entry.bodyIndexed : undefined;

  return (
    <CommandItem
      value={`${entry.kind} ${entry.path}`}
      onSelect={onSelect}
      disabled={disabled}
      data-testid={`command-palette-nav-${entry.kind}-${entry.path}`}
      className="items-start"
    >
      <FileEntryIcon
        bodyIndexed={bodyIndexed}
        className="mt-0.5 size-4"
        docExt={docExt}
        kind={entry.kind}
        path={entry.path}
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <UserText className="truncate font-medium">
          <HighlightedText query={query} text={title} />
        </UserText>
        <UserText className="truncate text-muted-foreground text-xs">
          <HighlightedText query={query} text={shownPath} />
        </UserText>
        {snippet ? (
          <UserText className="max-h-10 overflow-hidden text-muted-foreground text-xs leading-relaxed">
            <HighlightedText query={query} text={snippet} />
          </UserText>
        ) : null}
      </div>
    </CommandItem>
  );
}

type PaletteHintMode = OmnibarSearchHintMode | 'files-and-commands';

function assertNeverPaletteHintMode(mode: never): never {
  throw new Error(`Unhandled palette hint mode: ${JSON.stringify(mode as unknown)}`);
}

function assertNeverBrainApiUnavailableReason(reason: never): never {
  throw new Error(`Unhandled project API unavailable reason: ${JSON.stringify(reason as unknown)}`);
}

function SearchHintRow({
  mode,
  hint,
}: {
  mode: PaletteHintMode;
  hint: { text: ReactNode; action?: ReactNode } | null;
}) {
  return (
    <div
      className={
        hint === null
          ? undefined
          : 'flex flex-col gap-2 border-t px-3 py-2 text-muted-foreground text-xs'
      }
    >
      <div
        aria-live="polite"
        data-testid={hint === null ? undefined : `command-palette-search-hint-${mode}`}
      >
        {hint?.text}
      </div>
      {hint?.action}
    </div>
  );
}

function SearchHint({
  mode,
  inExclusiveMode,
  paletteModeKind,
  bridge,
}: {
  mode: PaletteHintMode;
  inExclusiveMode: boolean;
  paletteModeKind: 'normal' | 'tag-list' | 'tag-docs';
  bridge: OkDesktopBridge | null;
}) {
  const { t } = useLingui();
  const openFailed = useBrainOpenState().phase === 'failed';
  if (inExclusiveMode) return null;
  if (paletteModeKind !== 'normal') return null;
  return <SearchHintRow mode={mode} hint={searchHintContent(mode, bridge, t, openFailed)} />;
}

function searchHintContent(
  mode: PaletteHintMode,
  bridge: OkDesktopBridge | null,
  t: (message: MessageDescriptor) => string,
  openFailed: boolean,
): { text: ReactNode; action?: ReactNode } | null {
  switch (mode) {
    case 'idle':
    case 'content':
      return null;
    case 'files-and-commands':
      return { text: <Trans>Search matches file names, paths, folders, and commands.</Trans> };
    case 'name-only':
      return {
        text: (
          <Trans>
            Search matches file names, paths, folders, and page contents. To find text within an
            open text file, use{' '}
            <Kbd aria-label={formatShortcutLabel('find')}>{formatShortcut('find')}</Kbd>.
          </Trans>
        ),
      };
    case 'server-outdated':
      return {
        action: bridge ? <OutdatedServerRestart bridge={bridge} /> : null,
        text: (
          <Trans>
            This brain's server is older than this app, so search only matches file names, paths,
            and folders. Restart the server to search page contents.
          </Trans>
        ),
      };
    case 'empty':
      return {
        text: (
          <Trans>No matches. Some files are excluded from search (hidden or ignored files).</Trans>
        ),
      };
    case 'not-ready':
      return {
        text: <Trans>Search is still being prepared. Try again in a few minutes.</Trans>,
      };
    case 'refused-too-broad':
    case 'refused-too-long':
      return { text: t(SEARCH_REFUSAL_MESSAGE[mode]) };
    case 'disabled':
      return { text: t(SEARCH_DISABLED_MESSAGE) };
    case 'unavailable':
      return {
        text: openFailed ? (
          <Trans>
            Search is unavailable because this brain did not finish opening. Use Import again in the
            editor to open it.
          </Trans>
        ) : (
          <Trans>Search is unavailable for this brain.</Trans>
        ),
      };
    case 'paused':
    case 'failed':
      return {
        text: <Trans>Try again later.</Trans>,
      };
    default:
      return assertNeverPaletteHintMode(mode);
  }
}

export function computeVisibleSearchResults({
  searchResults,
  fallbackSearchResults,
  searchStatus,
}: {
  searchResults: readonly BrainSearchEntry[];
  fallbackSearchResults: readonly BrainEntry[];
  searchStatus: PaletteSearchStatus;
}): readonly (BrainEntry | BrainSearchEntry)[] {
  if (searchResults.length > 0) return searchResults;
  if (searchStatus === 'success') return [];
  return fallbackSearchResults;
}

function isShownBrain(brain: BrainIdentity, shown: ShownBrain | null): boolean {
  if (brain.host === 'device')
    return shown?.kind === 'local' && shown.brain.brainId === brain.brainId;
  return (
    shown?.kind === 'cloud' &&
    shown.brain.brainId === brain.brainId &&
    shown.brain.account.server === brain.server
  );
}

function useSingleFlight(): (run: () => Promise<unknown>) => void {
  const running = useRef(false);
  return (run) => {
    if (running.current) return;
    running.current = true;
    void run().finally(() => {
      running.current = false;
    });
  };
}

export function CommandPalette({ bridge = null, open, onOpenChange }: CommandPaletteProps) {
  const [bodyMounted, setBodyMounted] = useState(false);
  const runSkillCreate = useSingleFlight();
  if (open && !bodyMounted) setBodyMounted(true);
  const [createDialogKind, setCreateDialogKind] = useState<'file' | 'folder' | null>(null);
  const bugReport = useBugReport();
  const [reportBugHistoryOpen, setReportBugHistoryOpen] = useState(false);
  const [historyEverOpened, setHistoryEverOpened] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const installedAgents = useInstalledAgents();
  const { activeTarget } = useDocumentContext();
  const initialCreateDir = createDirForNavigationTarget(activeTarget);

  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      const isTrigger = matchesKeyboardShortcut(e, 'command-palette');
      if (!isTrigger) return;
      e.preventDefault();
      if (!open && isOverlayLayerOpen()) return;
      onOpenChange(!open);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onOpenChange, open]);

  return (
    <>
      {bodyMounted ? (
        <CommandPaletteBody
          bridge={bridge}
          open={open}
          onOpenChange={onOpenChange}
          onClosed={() => setBodyMounted(false)}
          installStates={installedAgents.states}
          refreshInstallStates={installedAgents.refresh}
          runSkillCreate={runSkillCreate}
          openNewItemDialog={setCreateDialogKind}
          reportBug={() => bugReport.start({ launcherBorne: true }, () => onOpenChange(false))}
          openBugReportHistory={() => {
            setHistoryEverOpened(true);
            setReportBugHistoryOpen(true);
          }}
          openFeedbackDialog={() => setFeedbackOpen(true)}
        />
      ) : null}

      <NewItemDialog
        open={createDialogKind === 'file'}
        onOpenChange={(next) => {
          if (!next) setCreateDialogKind(null);
        }}
        kind="file"
        initialDir={initialCreateDir}
      />
      <NewItemDialog
        open={createDialogKind === 'folder'}
        onOpenChange={(next) => {
          if (!next) setCreateDialogKind(null);
        }}
        kind="folder"
        initialDir={initialCreateDir}
      />
      {bridge ? <ReportBugDialog capture={bugReport.capture} onClose={bugReport.close} /> : null}
      {bridge && historyEverOpened ? (
        <Suspense fallback={null}>
          <BugReportHistoryDialog
            open={reportBugHistoryOpen}
            onOpenChange={setReportBugHistoryOpen}
            onReportABug={() =>
              bugReport.start({ launcherBorne: false }, () => setReportBugHistoryOpen(false))
            }
          />
        </Suspense>
      ) : null}
      <FeedbackFormDialog
        open={feedbackOpen}
        onOpenChange={setFeedbackOpen}
        source="command_palette"
      />
    </>
  );
}

interface CommandPaletteBodyProps {
  bridge: OkDesktopBridge | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onClosed: () => void;
  installStates: Record<HandoffTarget, InstallState>;
  refreshInstallStates: () => Promise<void>;
  runSkillCreate: (run: () => Promise<unknown>) => void;
  openNewItemDialog: PaletteCommandContext['openNewItemDialog'];
  reportBug: () => void;
  openBugReportHistory: () => void;
  openFeedbackDialog: () => void;
}

function CommandPaletteBody({
  bridge,
  open,
  onOpenChange,
  onClosed,
  installStates,
  refreshInstallStates,
  runSkillCreate,
  openNewItemDialog,
  reportBug,
  openBugReportHistory,
  openFeedbackDialog,
}: CommandPaletteBodyProps) {
  const openSettings = useOpenSettings();
  const { t } = useLingui();
  const singleFile = useSingleFileMode();
  const storeOwnsDocIdentity = useStoreOwnsDocIdentity();
  const fileOps = useFileOpsCapabilities();
  const fileOpsWaitForSetup = useFileOpsWaitForSetup();
  const { canEdit } = useDocumentAccess();
  const [query, setQuery] = useState('');
  const [settingsCount, setSettingsCount] = useState(0);
  const [settingsEngaged, setSettingsEngaged] = useState(false);
  const [searchOfflineError, setSearchOfflineError] = useState<unknown>(null);
  const [tagsListOfflineError, setTagsListOfflineError] = useState<unknown>(null);
  const [tagDocsOfflineError, setTagDocsOfflineError] = useState<unknown>(null);
  const [retryGeneration, setRetryGeneration] = useState(0);

  const deferredQuery = useDeferredValue(query);
  const paletteBrainSwitch = use(PaletteBrainSwitchContext);
  const shellBrainSearch = paletteBrainSwitch?.brainSearch ?? null;
  const currentBrain = shellBrainSearch?.current ?? null;
  const brainSearch = currentBrain === null ? null : shellBrainSearch;
  const badges = usePaletteBadges(open, query, setQuery);
  const {
    pickScope: setBrainScope,
    chosenTag,
    pickedMention,
    plainText,
    startQueryFilter,
  } = badges;
  const resetBadges = useEffectEvent(badges.reset);
  const brainScope: PaletteBrainScope =
    badges.chosenScope ??
    (currentBrain === null ? { kind: 'all' } : { kind: 'brain', ...currentBrain });
  const scopeName = brainScope.kind === 'brain' ? brainScope.name : null;
  const pickingBrain = brainSearch !== null && brainScope.kind === 'picking';
  const searchesShownBrain =
    brainSearch === null || (brainScope.kind === 'brain' && brainScope.key === currentBrain?.key);
  const searchedBrains =
    brainSearch === null || searchesShownBrain
      ? null
      : brainsInScope(brainScope, brainSearch.brains);
  const trimmedDeferredQuery = deferredQuery.trim();
  const [searchResults, setSearchResults] = useState<BrainSearchEntry[]>([]);
  const [searchStatus, setSearchStatus] = useState<PaletteSearchStatus>('idle');
  const settingUp = usePresentedPendingBrain() !== null;
  const [searchServerOutdated, setSearchServerOutdated] = useState(false);
  const [recentBrains, setRecentBrains] = useState<readonly RecentBrainEntry[]>([]);
  const shownBrain = useShownBrain();
  const [recentNavigation, setRecentNavigation] = useState<OmnibarRecentEntry[]>([]);
  const { createBlank: createBlankSkill } = useCreateBlankSkill();
  const openBlobRunner = useOpenBlobRunner();
  const spellcheck = useNativeMenuSnapshot(bridge, open && Boolean(bridge?.spellcheck));
  const [tagsList, setTagsList] = useState<TagSummaryEntry[]>([]);
  const [tagsListStatus, setTagsListStatus] = useState<'idle' | 'loading' | 'success' | 'error'>(
    'idle',
  );
  const [tagDocs, setTagDocs] = useState<TagDocEntry[]>([]);
  const [tagDocsStatus, setTagDocsStatus] = useState<'idle' | 'loading' | 'success' | 'error'>(
    'idle',
  );
  const tagsListFetchedRef = useRef(false);
  const listRef = useRef<HTMLDivElement>(null);
  useSelectFirstItemOn(listRef, deferredQuery);
  const inputRef = useRef<HTMLInputElement>(null);
  const { activeDocName, activeTarget } = useDocumentContext();
  const {
    pages,
    pageTitles,
    pageMeta,
    folderPaths,
    filePaths,
    assetPaths,
    documentIndex,
    loading: pagesLoading,
  } = usePageList();
  const workspace = useBrain();
  const { dispatch: dispatchHandoff } = useHandoffDispatch();
  const handoffInput = buildHandoffInput({ docName: activeDocName, workspace });

  const searchAvailable = useServerServesSearch();
  const workspaceEntries = buildWorkspaceEntries(
    pages,
    folderPaths,
    pageTitles,
    pageMeta,
    searchAvailable ? filePaths : new Set([...filePaths, ...assetPaths]),
  );
  const validRecentKeys = new Set(
    workspaceEntries.map((entry) => makeOmnibarRecentKey(entry.kind, entry.path)),
  );
  const visibleRecents = filterOmnibarRecents(recentNavigation, validRecentKeys);
  const otherRecentBrains = recentBrains.filter((entry) => !isShownBrain(entry.brain, shownBrain));
  const fallbackSearchResults =
    trimmedDeferredQuery === '' || !searchesShownBrain
      ? []
      : searchWorkspaceEntries(workspaceEntries, trimmedDeferredQuery, 8);

  useLayoutEffect(() => {
    if (open) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [open]);

  useEffect(() => {
    if (open) {
      setRecentNavigation(loadOmnibarRecents());
      void refreshInstallStates();
      const landing = bridge?.landing;
      if (landing !== undefined) {
        let cancelled = false;
        void runWithToast(async () => {
          const result = await landing.recentBrains();
          if (!cancelled) setRecentBrains(result);
        }, t`Failed to load recent brains.`);
        return () => {
          cancelled = true;
        };
      }
      return;
    }
    setQuery('');
    resetBadges();
    setSettingsEngaged(false);
    setTagsList([]);
    setTagsListStatus('idle');
    tagsListFetchedRef.current = false;
    setTagDocs([]);
    setTagDocsStatus('idle');
    setSearchOfflineError(null);
    setTagsListOfflineError(null);
    setTagDocsOfflineError(null);
  }, [open, bridge, refreshInstallStates, t]);

  useEffect(() => {
    void query;
    if (listRef.current) listRef.current.scrollTop = 0;
  }, [query]);

  const brainFilters = searchesShownBrain ? null : (brainSearch?.filters ?? null);
  const filtersReadShownBrain = brainFilters === null;
  const linkGraphServed = useHasLinkGraph();
  const canSearchTags = brainFilters !== null || searchAvailable || linkGraphServed;
  const filtersApply =
    !plainText && canSearchTags && (searchesShownBrain || (brainFilters !== null && !pickingBrain));
  const brainTags = usePaletteBrainTags(
    brainFilters,
    searchedBrains ?? [],
    open &&
      filtersApply &&
      chosenTag === null &&
      query.toLowerCase().startsWith(TAG_QUERY_PREFIX) &&
      deferredQuery.toLowerCase().startsWith(TAG_QUERY_PREFIX),
  );
  const shownTags = brainFilters === null ? tagsList : brainTags.tags;
  const knownTagNames = new Set(shownTags.map((tag) => tag.name));
  const pickedTag = chosenTag ?? typedTagPick(query, knownTagNames);
  const paletteMode = filtersApply
    ? parseTagPaletteQuery(deferredQuery, knownTagNames, pickedTag)
    : ({ kind: 'normal', query: deferredQuery } as const);
  const isTagMode = paletteMode.kind !== 'normal';
  const mentionQuery = filtersApply ? parseMentionPaletteQuery(deferredQuery) : null;
  const shownBrainMentions = useSyncExternalStore(
    subscribeMentionPeopleAvailability,
    mentionPeopleAvailable,
  );
  const canSearchMentions = brainFilters !== null || (searchAvailable && shownBrainMentions);
  const isMentionMode = canSearchMentions && mentionQuery !== null;
  const commentsAvailable = useCommentsAvailable();
  const canSearchComments = searchesShownBrain && commentsAvailable;
  const commentsApply = !plainText && canSearchComments;
  const commentQuery = commentsApply ? parseCommentPaletteQuery(deferredQuery) : null;
  const isCommentMode = commentQuery !== null;
  const inExclusiveMode = isTagMode || isMentionMode || isCommentMode || pickingBrain;
  const queryParts = splitPaletteQuery(query, {
    filters: filtersApply,
    mentions: canSearchMentions,
    comments: commentsApply,
    pickedTag,
    pickedMention,
  });
  const {
    changeText: changeQueryText,
    removeQueryBadge,
    searchEveryBrain,
    removeLastBadge,
  } = badges.actions(queryParts, brainScope, brainSearch !== null);
  const brainsQueryText = brainSearchQuery(queryParts.text);
  const settledSearch = useSettledBrainsSearch(brainScope, brainsQueryText);
  const [capNoticeSlot, setCapNoticeSlot] = useState<HTMLElement | null>(null);
  const PaletteSettings = use(PaletteSettingsContext);
  if (
    !settingsEngaged &&
    PaletteSettings !== null &&
    !inExclusiveMode &&
    isSettingsSearchQuery(deferredQuery)
  )
    setSettingsEngaged(true);
  const settingsShown = PaletteSettings !== null && !inExclusiveMode && settingsCount > 0;
  const tagDocsName = paletteMode.kind === 'tag-docs' ? paletteMode.tagName : '';
  const offlineError =
    isMentionMode || isCommentMode || brainFilters !== null
      ? null
      : paletteMode.kind === 'tag-list'
        ? tagsListOfflineError
        : paletteMode.kind === 'tag-docs'
          ? tagDocsOfflineError
          : searchAvailable && trimmedDeferredQuery
            ? searchOfflineError
            : null;
  const searchSettingUp =
    settingUp &&
    !isMentionMode &&
    (isCommentMode ||
      (isTagMode && brainFilters === null) ||
      (searchAvailable && trimmedDeferredQuery !== ''));
  const readsUnavailable = searchSettingUp || isCloudNetworkError(offlineError);
  const activeReadStatus =
    paletteMode.kind === 'tag-list'
      ? tagsListStatus
      : paletteMode.kind === 'tag-docs'
        ? tagDocsStatus
        : searchStatus;

  // biome-ignore lint/correctness/useExhaustiveDependencies: tag read state is sampled on mode changes and connectivity retries.
  useEffect(() => {
    if (!open || !isTagMode || settingUp || !filtersReadShownBrain) {
      if (tagsListStatus === 'loading' && isCloudNetworkError(tagsListOfflineError)) {
        tagsListFetchedRef.current = false;
        setTagsListStatus('idle');
      }
      return;
    }
    if (tagsListFetchedRef.current) return;
    tagsListFetchedRef.current = true;
    setTagsListStatus('loading');
    let cancelled = false;
    let settled = false;
    void fetchTagsList()
      .then((tags) => {
        if (cancelled) return;
        settled = true;
        setTagsListOfflineError(null);
        setTagsList(tags);
        setTagsListStatus('success');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        settled = true;
        setTagsListOfflineError((previous: unknown) => nextTagOfflineError(previous, err));
        console.error('[command-palette-tag] fetch tags failed', err);
        setTagsList([]);
        setTagsListStatus('error');
      });
    return () => {
      cancelled = true;
      if (!settled) tagsListFetchedRef.current = false;
    };
  }, [open, isTagMode, retryGeneration, settingUp, filtersReadShownBrain]);

  const tagDocsTarget =
    paletteMode.kind === 'tag-docs' && brainFilters === null ? paletteMode.tagName : null;
  // biome-ignore lint/correctness/useExhaustiveDependencies: retryGeneration restarts the load after a connectivity retry.
  useEffect(() => {
    if (!open || tagDocsTarget === null || settingUp) {
      setTagDocs([]);
      setTagDocsStatus('idle');
      return;
    }
    setTagDocsStatus('loading');
    setTagDocs([]);
    let cancelled = false;
    void fetchDocsForTag(tagDocsTarget)
      .then((docs) => {
        if (cancelled) return;
        setTagDocsOfflineError(null);
        setTagDocs(docs);
        setTagDocsStatus('success');
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setTagDocsOfflineError((previous: unknown) => nextTagOfflineError(previous, err));
        console.error('[command-palette-tag] fetch tag docs failed', err);
        setTagDocs([]);
        setTagDocsStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [open, tagDocsTarget, retryGeneration, settingUp]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: retryGeneration restarts the load after a connectivity retry.
  useEffect(() => {
    if (
      !open ||
      !searchAvailable ||
      !trimmedDeferredQuery ||
      inExclusiveMode ||
      pagesLoading ||
      settingUp ||
      !searchesShownBrain
    ) {
      setSearchResults([]);
      setSearchStatus('idle');
      setSearchServerOutdated(false);
      return;
    }

    let cancelled = false;
    let warmingSince: number | null = null;
    let unnamedWaits = 0;
    let brainIdPolls = 0;
    let activeController: AbortController | null = null;
    let timeoutTimer: number | undefined;
    let retryTimer: number | undefined;
    setSearchStatus((previous) => (previous === 'warming' ? 'warming' : 'loading'));

    const settle = (status: SearchStopStatus | 'error') => {
      setSearchResults([]);
      setSearchStatus(status);
    };
    const settleError = () => settle('error');

    const scheduleWarmingRetry = (serverWaitMs: number | undefined): boolean => {
      if (cancelled || warmingSince === null) return false;
      const named =
        serverWaitMs !== undefined && serverWaitMs >= COMMAND_PALETTE_SEARCH_WARMING_POLL_MS;
      if (!named) {
        if (unnamedWaits >= COMMAND_PALETTE_SEARCH_MAX_WARMING_POLLS) return false;
        unnamedWaits += 1;
      }
      const delayMs = named ? serverWaitMs : COMMAND_PALETTE_SEARCH_WARMING_POLL_MS;
      if (Date.now() + delayMs - warmingSince > COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS)
        return false;
      retryTimer = window.setTimeout(run, delayMs);
      return true;
    };

    const keepWarming = (serverWaitMs: number | undefined) => {
      if (warmingSince === null) {
        warmingSince = Date.now();
        setSearchResults([]);
        setSearchStatus('warming');
      }
      if (!scheduleWarmingRetry(serverWaitMs)) settle('not-ready');
    };

    const settleErrorOrRetry = (serverWaitMs?: number) => {
      if (cancelled) return;
      if (scheduleWarmingRetry(serverWaitMs)) return;
      settleError();
    };

    const settleUnavailable = (error: BrainApiUnavailableError) => {
      switch (error.reason) {
        case 'server-outdated':
          setSearchServerOutdated(true);
          settleError();
          return;
        case 'no-project-id':
          if (brainIdPolls < COMMAND_PALETTE_SEARCH_MAX_BRAIN_ID_POLLS) {
            brainIdPolls += 1;
            retryTimer = window.setTimeout(run, COMMAND_PALETTE_SEARCH_WARMING_POLL_MS);
            return;
          }
          settleError();
          return;
        case 'no-client':
        case 'brain-setting-up':
          settleError();
          return;
        default:
          return assertNeverBrainApiUnavailableReason(error.reason);
      }
    };

    function run() {
      const controller = new AbortController();
      activeController = controller;
      timeoutTimer = window.setTimeout(() => {
        controller.abort();
        settleErrorOrRetry();
      }, COMMAND_PALETTE_SEARCH_TIMEOUT_MS);

      let retryAfter: number | undefined;
      void fetchBrainSearchEntries(trimmedDeferredQuery, {
        signal: controller.signal,
        observe: (response) => {
          retryAfter = retryAfterMs(response.headers.get('Retry-After'), Date.now());
        },
      })
        .then(({ entries }) => {
          window.clearTimeout(timeoutTimer);
          if (cancelled) return;
          setSearchOfflineError(null);
          setSearchServerOutdated(false);
          setSearchResults(entries);
          setSearchStatus('success');
        })
        .catch((error: unknown) => {
          window.clearTimeout(timeoutTimer);
          if (cancelled) return;
          if (error instanceof Error && error.name === 'AbortError') return;
          setSearchOfflineError(isCloudNetworkError(error) ? error : null);
          if (error instanceof BrainApiUnavailableError) {
            settleUnavailable(error);
            return;
          }
          const failure = classifyPublicApiError(error);
          const refused =
            failure.defined && failure.status === 400 ? readSearchRefused(failure.data) : undefined;
          if (refused !== undefined) {
            settle(searchRefusalHint(refused.reason));
            return;
          }
          const refusal =
            failure.defined && failure.status === 503
              ? readSearchUnavailable(failure.data)
              : undefined;
          const serverWaitMs =
            refusal?.retryAfterSeconds === undefined
              ? retryAfter
              : refusal.retryAfterSeconds * 1000;
          console.debug('[command-palette-search] search failed', {
            reason: refusal?.reason ?? failure.kind,
            error,
          });
          switch (refusal?.reason) {
            case 'index_building':
              keepWarming(serverWaitMs);
              return;
            case 'transient':
              settleErrorOrRetry(serverWaitMs);
              return;
            case 'index_paused':
              settle('paused');
              return;
            case 'disabled':
              settle('disabled');
              return;
            default:
              if (refusal?.retryable === true || searchFailureClears(failure, serverWaitMs))
                settleErrorOrRetry(serverWaitMs);
              else if (failure.status === 503 && failure.source === 'api') settle('unavailable');
              else settleError();
          }
        });
    }
    run();

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutTimer);
      window.clearTimeout(retryTimer);
      activeController?.abort();
    };
  }, [
    open,
    searchAvailable,
    trimmedDeferredQuery,
    inExclusiveMode,
    pagesLoading,
    retryGeneration,
    settingUp,
    searchesShownBrain,
  ]);

  const runAction = (fn: () => Promise<void> | void, fallback = t`Command failed.`) => {
    onOpenChange(false);
    void runWithToast(async () => {
      await fn();
    }, fallback);
  };

  const onRemoveRecent = (key: string) => {
    const landing = bridge?.landing;
    const entry = recentBrains.find((candidate) => brainKey(candidate.brain) === key);
    if (landing === undefined || entry === undefined) return;
    void runWithToast(async () => {
      await landing.forgetRecent({ brain: entry.brain });
      setRecentBrains((current) =>
        current.filter((candidate) => brainKey(candidate.brain) !== key),
      );
    }, t`Failed to remove brain.`);
  };

  function rememberNavigation(entry: BrainEntry | OmnibarRecentEntry) {
    const nextEntry = {
      kind: entry.kind,
      path: entry.path,
      lastOpenedAt: new Date().toISOString(),
    } satisfies OmnibarRecentEntry;
    const nextRecents = rememberOmnibarRecent(loadOmnibarRecents(), nextEntry);
    saveOmnibarRecents(nextRecents);
    setRecentNavigation(nextRecents);
  }

  function navigateToEntry(entry: BrainEntry | OmnibarRecentEntry) {
    onOpenChange(false);
    rememberNavigation(entry);
    if (entry.kind === 'folder') {
      openFromPalette(hashFromFolderPath(entry.path));
      return;
    }
    if ('documentPath' in entry && entry.documentPath !== undefined) {
      openFromPalette(hashFromDocPath(entry.documentPath));
      return;
    }

    const opensAsAsset =
      !pages.has(entry.path) &&
      (filePaths.has(entry.path) || assetPaths.has(entry.path) || !looksLikePagePath(entry.path)) &&
      !isTextDocumentName(entry.path);
    if (opensAsAsset) {
      openFromPalette(hashFromAssetPath(entry.path));
      return;
    }
    const hash = hashFromListedDoc(documentIndex, entry.path);
    if (hash !== null) openFromPalette(hash);
  }

  const showRecentNavigation =
    !inExclusiveMode &&
    searchesShownBrain &&
    trimmedDeferredQuery === '' &&
    visibleRecents.length > 0;
  const wantsBrainResults = !inExclusiveMode && searchedBrains !== null && brainsQueryText !== '';
  const visibleSearchResults = searchAvailable
    ? computeVisibleSearchResults({ searchResults, fallbackSearchResults, searchStatus })
    : fallbackSearchResults;
  const showNavigation = !inExclusiveMode && visibleSearchResults.length > 0;
  const showSearchPreparing =
    !readsUnavailable &&
    !inExclusiveMode &&
    trimmedDeferredQuery !== '' &&
    ((pagesLoading && !showNavigation) ||
      (searchesShownBrain && searchAvailable && searchStatus === 'warming'));
  const showSearchLoading =
    searchAvailable &&
    !readsUnavailable &&
    !inExclusiveMode &&
    trimmedDeferredQuery !== '' &&
    searchStatus === 'loading' &&
    !showNavigation &&
    !showSearchPreparing;
  const searchStopped =
    searchStopStatus(searchStatus) ??
    (searchStatus === 'error' && !readsUnavailable ? 'failed' : undefined);
  const hintSearchResults = searchStatus === 'warming' ? [] : visibleSearchResults;
  const searchHintMode =
    !searchAvailable || readsUnavailable || !searchesShownBrain
      ? 'idle'
      : classifyOmnibarSearchHint(trimmedDeferredQuery, hintSearchResults, {
          serverOutdated: searchServerOutdated,
          pending: showSearchPreparing || showSearchLoading,
          ...(searchStopped === undefined ? {} : { stopped: searchStopped }),
        });
  const rankedBrains = rankRows(otherRecentBrains, deferredQuery, (row) => ({
    label: `${row.name} ${row.folder ?? ''}`,
    keywords: ['open recent project'],
  })).slice(0, 10);
  const recentLanding = bridge?.landing;
  const showBrainRecents =
    !inExclusiveMode && recentLanding !== undefined && rankedBrains.length > 0;
  const rankedSwitchBrains = rankRows(paletteBrainSwitch?.brains ?? [], deferredQuery, (row) => ({
    label: row.name,
    keywords: ['switch project'],
  })).slice(0, 10);
  const showSwitchBrains = !inExclusiveMode && rankedSwitchBrains.length > 0;
  const isEmbedded = useIsEmbedded();
  const hostAgentTargets = VISIBLE_TARGETS.filter((target) =>
    isTargetOfferedOnHost(target, {
      platform: bridge?.platform,
      installed: installStates[target.id]?.installed,
    }),
  );
  const rankedAgentTargets = rankRows(hostAgentTargets, deferredQuery, (target) => {
    const displayName = target.displayName;
    return {
      label: t`Open with AI ${displayName} Desktop`,
      keywords: [target.id, 'agent handoff', 'open in'],
    };
  });
  const showAgentGroup =
    !inExclusiveMode && !isEmbedded && handoffInput !== null && rankedAgentTargets.length > 0;
  const showTagDocsEmpty =
    !readsUnavailable &&
    paletteMode.kind === 'tag-docs' &&
    tagDocsStatus === 'success' &&
    tagDocs.length === 0;
  const showTagDocsNarrowedEmpty =
    !readsUnavailable &&
    paletteMode.kind === 'tag-docs' &&
    tagDocsStatus === 'success' &&
    tagDocs.length > 0 &&
    filterTagDocs(tagDocs, paletteMode.filter).length === 0;

  const viewMenuState = useViewMenuState();
  const chatHistorySide = physicalSide(useChatHistorySide(), useDocumentDirection());
  const syncedFolderActive = useSyncedFolderActive();
  const localFsServed = useHasLocalFs();
  const agentChatsHosted = useHostsAgentChats();
  const runMenuAction = (action: OkMenuAction) => {
    onOpenChange(false);
    emitLocalMenuAction(action, { launcherBorne: true });
  };
  const openExternalUrl = (url: string) => {
    onOpenChange(false);
    openExternalUrlViaHost(
      url,
      bridge ? { okDesktop: { shell: bridge.shell } } : { okDesktop: undefined },
    );
  };
  const paletteCtx: PaletteCommandContext = {
    bridge,
    singleFile,
    storeOwnsDocIdentity,
    fileOps,
    fileOpsWaitForSetup,
    canEdit,
    activeDocName,
    contextualTargetKind: brainContextualTargetKind(activeTarget),
    viewMenuState,
    chatHistorySide,
    syncedFolderActive,
    linkGraphServed,
    localFsServed,
    agentChatsHosted,
    canChangeSpellCheck: spellcheck?.canChangeSpellCheck === true,
    emitMenuAction: runMenuAction,
    runAction,
    openExternalUrl,
    closePalette: () => onOpenChange(false),
    openNewItemDialog,
    reportBug,
    openSettings,
    openBugReportHistory,
    openFeedbackDialog,
    createBlankSkill: () => runSkillCreate(() => createBlankSkill('project')),
    openBlobRun: () => openBlobRunner?.(),
  };
  const visibleFixedCommands = inExclusiveMode
    ? []
    : rankRows(
        PALETTE_COMMANDS.flatMap((cmd) => {
          if (!cmd.available(paletteCtx)) return [];
          if (cmd.visibility === 'search-only' && trimmedDeferredQuery === '') return [];
          return [{ cmd, label: cmd.label(paletteCtx) }];
        }),
        deferredQuery,
        ({ cmd, label }) => ({ label, keywords: cmd.keywords }),
      ).map(({ row, rank }) => ({ ...row, rank }));
  const hasVisibleFixedCommand = visibleFixedCommands.length > 0;
  const footerHintMode: OmnibarSearchHintMode =
    searchHintMode === 'empty' && (showSwitchBrains || hasVisibleFixedCommand || settingsShown)
      ? 'idle'
      : searchHintMode;
  const commandGroupHeading = (group: PaletteCommandGroup): string => {
    switch (group) {
      case 'commands':
        return t`Commands`;
      case 'project':
        return t`Brain`;
      case 'file':
        return t`File`;
      case 'view':
        return t`View`;
      case 'terminal':
        return t`Terminal`;
      case 'app':
        return t`Application`;
    }
  };
  const renderCommandGroup = (group: PaletteCommandGroup) => {
    const rows = visibleFixedCommands.filter((row) => row.cmd.group === group);
    if (rows.length === 0) return null;
    return (
      <CommandGroup key={group} heading={commandGroupHeading(group)}>
        {rows.map(({ cmd, label }) => {
          const shortcut =
            cmd.shortcutId !== undefined && (cmd.shortcutDesktopOnly !== true || bridge !== null)
              ? formatShortcut(cmd.shortcutId)
              : null;
          const enabled = cmd.enabled(paletteCtx);
          const disabledReason = enabled ? null : cmd.disabledReason(paletteCtx);
          return (
            <CommandItem
              key={cmd.id}
              value={`${label} ${cmd.keywords.join(' ')}`}
              disabled={!enabled}
              onSelect={() => {
                if (!enabled) return;
                cmd.dispatch(paletteCtx);
              }}
              data-testid={`command-palette-${cmd.id}`}
              aria-label={disabledReason?.ariaLabel}
            >
              <cmd.icon />
              <span>{label}</span>
              {cmd.checked?.(paletteCtx) ? (
                <Check className="ml-auto text-muted-foreground" aria-hidden="true" />
              ) : null}
              {disabledReason ? (
                <span aria-hidden="true" className="ml-auto text-muted-foreground text-xs">
                  {disabledReason.hint}
                </span>
              ) : null}
              {shortcut ? <CommandShortcut>{shortcut}</CommandShortcut> : null}
            </CommandItem>
          );
        })}
      </CommandGroup>
    );
  };

  const hasAnyResults =
    inExclusiveMode ||
    showRecentNavigation ||
    showNavigation ||
    showSearchLoading ||
    showSearchPreparing ||
    showBrainRecents ||
    showSwitchBrains ||
    showAgentGroup ||
    wantsBrainResults ||
    hasVisibleFixedCommand ||
    settingsShown;

  const pickPerson = (person: CommentMentionCandidate) => {
    badges.pickPerson(person);
    inputRef.current?.focus();
  };
  const openBrainResult = (brainKey: string, entry: BrainSearchEntry) => {
    if (brainKey === currentBrain?.key) {
      if (entry.kind === 'file' && entry.bodyIndexed === true) {
        onOpenChange(false);
        rememberNavigation(entry);
        const hash = documentEntryHash(entry, documentIndex);
        if (hash !== null) openFromPalette(hash);
        return;
      }
      navigateToEntry(entry);
      return;
    }
    onOpenChange(false);
    brainSearch?.open(brainKey, entry);
  };
  function navigateToTagDocs(tagName: string) {
    badges.pickTag(tagName);
  }
  const shownTagDocs =
    paletteMode.kind === 'tag-docs' ? filterTagDocs(tagDocs, paletteMode.filter) : tagDocs;

  useCloudOfflineRetry(open && activeReadStatus === 'error' ? offlineError : null, () => {
    if (paletteMode.kind === 'tag-list') setTagsListStatus('loading');
    else if (paletteMode.kind === 'tag-docs') setTagDocsStatus('loading');
    else setSearchStatus('loading');
    tagsListFetchedRef.current = false;
    setRetryGeneration((generation) => generation + 1);
  });

  const firstRank = (rows: readonly { rank: number }[]) =>
    rows[0]?.rank ?? Number.POSITIVE_INFINITY;
  const commandGroupBlock = (group: PaletteCommandGroup) => ({
    key: group,
    rank: firstRank(visibleFixedCommands.filter((row) => row.cmd.group === group)),
    node: renderCommandGroup(group),
  });
  const rankedCommandBlocks = [
    commandGroupBlock('commands'),
    {
      key: 'open-with-ai',
      rank: firstRank(rankedAgentTargets),
      node: showAgentGroup ? (
        <CommandGroup heading={t`Open with AI`}>
          {rankedAgentTargets.map(({ row: target }) => {
            const installState = installStates[target.id];
            const enabled = installState.installed === true && handoffInput !== null;
            const displayName = target.displayName;
            const hint =
              installState.installed === null
                ? t`Detecting`
                : installState.installed === false
                  ? t`Not installed`
                  : null;
            const accessibleLabel = hint
              ? t`Open with AI ${displayName} Desktop, ${hint}`
              : t`Open with AI ${displayName} Desktop`;

            return (
              <CommandItem
                key={target.id}
                value={`send to ai ${target.displayName} desktop ${target.id} agent open in`}
                disabled={!enabled}
                onSelect={() => {
                  if (!enabled || !handoffInput) return;
                  onOpenChange(false);
                  void dispatchHandoff(target.id, handoffInput, { installState });
                }}
                data-testid={`command-palette-open-in-${target.id}`}
                aria-label={accessibleLabel}
              >
                <span className="flex-1">
                  <Trans>Open with AI {displayName} Desktop</Trans>
                </span>
                {hint ? (
                  <span aria-hidden="true" className="ml-auto text-muted-foreground text-xs">
                    {hint}
                  </span>
                ) : null}
              </CommandItem>
            );
          })}
        </CommandGroup>
      ) : null,
    },
    commandGroupBlock('project'),
    {
      key: 'switch-projects',
      rank: firstRank(rankedSwitchBrains),
      node: showSwitchBrains ? (
        <CommandGroup heading={t`Switch brain`}>
          {rankedSwitchBrains.map(({ row }) => (
            <CommandItem
              key={row.key}
              value={row.key}
              onSelect={() => {
                onOpenChange(false);
                row.switchTo();
              }}
            >
              {row.icon}
              <UserText className="truncate">{row.name}</UserText>
            </CommandItem>
          ))}
        </CommandGroup>
      ) : null,
    },
    {
      key: 'recent-projects',
      rank: firstRank(rankedBrains),
      node:
        showBrainRecents && recentLanding !== undefined ? (
          <CommandGroup heading={t`Open recent brain`}>
            {rankedBrains.map(({ row }) => {
              const key = brainKey(row.brain);
              return (
                <RecentItemContextMenu
                  key={key}
                  path={key}
                  onRemoveRecent={onRemoveRecent}
                  testIdPrefix="command-palette-recent"
                >
                  <div className="group/recent relative flex items-center">
                    <CommandItem
                      value={`${row.name} ${row.folder ?? ''} ${key} recent project`}
                      onSelect={() =>
                        runAction(
                          () => recentLanding.land({ kind: 'brain', brain: row.brain }),
                          t`Failed to open brain.`,
                        )
                      }
                      data-testid={`command-palette-recent-${key}`}
                      className="flex-1 items-start pr-8"
                    >
                      <BrainIcon className="mt-0.5" />
                      <div className="flex min-w-0 flex-col gap-1">
                        <UserText className="truncate font-medium">{row.name}</UserText>
                        {row.folder === null ? null : (
                          <UserText className="truncate text-muted-foreground text-xs">
                            {row.folder}
                          </UserText>
                        )}
                      </div>
                    </CommandItem>
                    <RecentRemoveButton
                      path={key}
                      name={row.name}
                      onRemoveRecent={onRemoveRecent}
                      testIdPrefix="command-palette-recent"
                    />
                  </div>
                </RecentItemContextMenu>
              );
            })}
          </CommandGroup>
        ) : null,
    },
    commandGroupBlock('file'),
    commandGroupBlock('view'),
    commandGroupBlock('terminal'),
    commandGroupBlock('app'),
  ].sort((a, b) => a.rank - b.rank);

  const inputPlaceholder = pickingBrain
    ? t`Find a brain`
    : paletteMode.kind === 'tag-list'
      ? t`Find a tag`
      : isMentionMode && pickedMention === null
        ? t`Find a mention`
        : isCommentMode
          ? t`Search comments`
          : t`Search files, folders, or commands`;

  return (
    <CommandDialog
      open={open}
      onOpenChange={onOpenChange}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
      title={t`Workspace Command Palette`}
      description={t`Search files, folders, and commands for the current workspace.`}
      className="sm:max-w-2xl"
      commandProps={{
        label: t`Search files, folders, or commands`,
        shouldFilter: false,
        vimBindings: false,
        onKeyDown: activateFocusedControlOnEnter,
        className:
          '[&_[cmdk-input-wrapper]_svg]:h-4 [&_[cmdk-input-wrapper]_svg]:w-4 [&_[cmdk-item]_svg]:h-4 [&_[cmdk-item]_svg]:w-4',
      }}
      contentAttributes={{ 'data-bug-report-launcher': '' }}
    >
      <CommandInput
        ref={inputRef}
        value={queryParts.text}
        onValueChange={changeQueryText}
        onKeyDown={(event) => {
          keepCaretKeysInInput(event);
          badges.undoRemoval(event);
          if (backspaceAtInputStart(event) && removeLastBadge()) event.preventDefault();
        }}
        placeholder={inputPlaceholder}
        leading={
          <>
            {brainSearch === null ? null : (
              <CommandPaletteBrainBadge
                scope={brainScope}
                brains={brainSearch.brains}
                onRemove={() => {
                  searchEveryBrain();
                  inputRef.current?.focus();
                }}
              />
            )}
            {queryParts.badge === null ? null : (
              <CommandPaletteQueryBadge
                badge={queryParts.badge}
                onRemove={() => {
                  removeQueryBadge();
                  inputRef.current?.focus();
                }}
              />
            )}
          </>
        }
      />
      <div className="flex flex-wrap gap-1.5 border-b px-3 py-2 empty:hidden">
        {brainSearch !== null && !pickingBrain ? (
          <PaletteFilterChip
            icon={Brain}
            testId="command-palette-filter-brain"
            onToggle={() => {
              startQueryFilter('');
              setBrainScope({ kind: 'picking' });
              inputRef.current?.focus();
            }}
          >
            <Trans>In a brain</Trans>
          </PaletteFilterChip>
        ) : null}
        {(searchesShownBrain || brainFilters !== null) && !pickingBrain && canSearchTags ? (
          <PaletteFilterChip
            icon={Hash}
            active={isTagMode}
            testId="command-palette-filter-tag"
            onToggle={() => {
              startQueryFilter(isTagMode ? '' : TAG_QUERY_PREFIX);
              inputRef.current?.focus();
            }}
          >
            <Trans>By tag</Trans>
          </PaletteFilterChip>
        ) : null}
        {(searchesShownBrain || brainFilters !== null) && !pickingBrain && canSearchMentions ? (
          <PaletteFilterChip
            icon={AtSign}
            active={isMentionMode}
            testId="command-palette-filter-mention"
            onToggle={() => {
              startQueryFilter(isMentionMode ? '' : MENTION_QUERY_PREFIX);
              inputRef.current?.focus();
            }}
          >
            <Trans>By mention</Trans>
          </PaletteFilterChip>
        ) : null}
        {canSearchComments && !pickingBrain ? (
          <PaletteFilterChip
            icon={MessageSquare}
            active={isCommentMode}
            testId="command-palette-filter-comment"
            onToggle={() => {
              startQueryFilter(isCommentMode ? '' : COMMENT_QUERY_PREFIX);
              inputRef.current?.focus();
            }}
          >
            <Trans>In comments</Trans>
          </PaletteFilterChip>
        ) : null}
      </div>
      <p
        ref={setCapNoticeSlot}
        role="status"
        className="border-b px-4 py-1.5 text-muted-foreground text-xs empty:sr-only empty:border-0 empty:p-0"
        data-testid="command-palette-brains-cap"
      />
      <CommandList ref={listRef}>
        {!hasAnyResults && !readsUnavailable && !SEARCH_HINT_REPLACES_EMPTY_ROW[searchHintMode] ? (
          <CommandEmpty>
            <Trans>No matching commands.</Trans>
          </CommandEmpty>
        ) : null}

        {pickingBrain ? (
          <CommandPaletteBrainPickGroup
            brains={brainSearch.brains}
            query={query}
            onPick={(brain) => {
              setBrainScope({ kind: 'brain', key: brain.key, name: brain.name });
              setQuery('');
              inputRef.current?.focus();
            }}
          />
        ) : null}

        {paletteMode.kind === 'tag-list' ? (
          <CommandPaletteTagList
            query={paletteMode.query}
            tags={shownTags}
            status={brainFilters === null ? tagsListStatus : brainTags.status}
            unavailable={readsUnavailable}
            incomplete={brainFilters !== null && brainTags.incomplete}
            truncated={brainFilters !== null && brainTags.truncated}
            noBrain={brainFilters !== null && searchedBrains?.length === 0 && scopeName !== null}
            inactive={query !== deferredQuery}
            onPick={navigateToTagDocs}
          />
        ) : null}

        {paletteMode.kind === 'tag-docs' && brainSearch !== null && brainFilters !== null ? (
          <CommandPaletteBrainResults
            query=""
            brains={searchedBrains ?? []}
            scopeName={scopeName}
            stale={false}
            closing={!open}
            inactive={query !== deferredQuery}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            filter={{ kind: 'tag', name: paletteMode.tagName, text: paletteMode.filter }}
            onOpen={openBrainResult}
          />
        ) : null}

        {paletteMode.kind === 'tag-docs' && brainFilters === null ? (
          <CommandGroup heading={t`Docs tagged #${tagDocsName}`}>
            {tagDocsStatus === 'loading' && !readsUnavailable ? (
              <CommandEmpty>
                <Trans>Loading docs</Trans>
              </CommandEmpty>
            ) : null}
            {tagDocsStatus === 'error' && !readsUnavailable ? (
              <CommandEmpty>
                <Trans>
                  Failed to load docs. Press <Kbd aria-label={t`Escape`}>Esc</Kbd> and re-open to
                  retry.
                </Trans>
              </CommandEmpty>
            ) : null}
            {showTagDocsEmpty ? (
              <CommandEmpty>{t`No docs registered under #${tagDocsName}.`}</CommandEmpty>
            ) : null}
            {showTagDocsNarrowedEmpty ? (
              <CommandEmpty>
                <Trans>No matches.</Trans>
              </CommandEmpty>
            ) : null}
            {shownTagDocs.map((doc) => {
              const title = doc.title || doc.docName.split('/').pop() || doc.docName;
              const viaTags = doc.matchingTags
                .filter((tag) => tag !== paletteMode.tagName)
                .map((tag) => `#${tag}`)
                .join(', ');
              return (
                <CommandItem
                  key={`tag-doc:${doc.docName}`}
                  value={`tag-doc ${doc.docName}`}
                  onSelect={() => {
                    onOpenChange(false);
                    openFromPalette(hashFromDocPath(doc.path));
                  }}
                  data-testid={`command-palette-tag-doc-${doc.docName}`}
                  className="items-start"
                >
                  <FileText className="mt-0.5" />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <UserText className="truncate font-medium">{title}</UserText>
                    <UserText className="truncate text-muted-foreground text-xs">
                      {doc.docName}
                    </UserText>
                    {doc.matchingTags.length > 0 &&
                    doc.matchingTags.some((tag) => tag !== paletteMode.tagName) ? (
                      <span className="truncate text-muted-foreground text-[11px]">
                        <Trans>via {viaTags}</Trans>
                      </span>
                    ) : null}
                  </div>
                </CommandItem>
              );
            })}
          </CommandGroup>
        ) : null}

        {isMentionMode && mentionQuery !== null && brainSearch !== null && brainFilters !== null ? (
          <CommandPaletteBrainMentionResults
            query={mentionQuery}
            brains={searchedBrains ?? []}
            scopeName={scopeName}
            closing={!open}
            inactive={query !== deferredQuery}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            filters={brainFilters}
            picked={badges.pickedPerson}
            onPickPerson={pickPerson}
            onOpen={openBrainResult}
          />
        ) : null}

        {isMentionMode && mentionQuery !== null && brainFilters === null ? (
          <CommandPaletteMentionResults
            query={mentionQuery}
            picked={badges.pickedPerson}
            inactive={query !== deferredQuery}
            onPickPerson={pickPerson}
            onOpenDoc={navigateToEntry}
          />
        ) : null}

        {commentQuery !== null ? (
          <CommandPaletteCommentResults
            query={commentQuery}
            unavailable={readsUnavailable}
            inactive={query !== deferredQuery}
            onOpenThread={(thread) => {
              onOpenChange(false);
              openFromPalette(hashFromThreadId(thread.id));
            }}
          />
        ) : null}

        {showRecentNavigation ? (
          <CommandGroup heading={t`Recently opened`}>
            {visibleRecents.map((entry) => (
              <NavigationItem
                key={makeOmnibarRecentKey(entry.kind, entry.path)}
                entry={entry}
                onSelect={() => navigateToEntry(entry)}
              />
            ))}
          </CommandGroup>
        ) : null}

        {rankedCommandBlocks.map((block) => (
          <Fragment key={block.key}>{block.node}</Fragment>
        ))}

        {wantsBrainResults && brainSearch !== null && searchedBrains !== null ? (
          <CommandPaletteBrainResults
            query={settledSearch.query}
            brains={searchedBrains}
            scopeName={scopeName}
            stale={settledSearch.stale}
            closing={!open}
            capNoticeSlot={capNoticeSlot}
            brainSearch={brainSearch}
            onOpen={openBrainResult}
          />
        ) : null}

        {(wantsBrainResults || (brainFilters !== null && (isTagMode || isMentionMode))) &&
        brainScope.kind === 'all' ? (
          <CommandPaletteBrainDiscoveryStatus
            status={paletteBrainSwitch?.brainDiscovery?.status ?? 'ready'}
            settingUp={paletteBrainSwitch?.brainDiscovery?.settingUp ?? 0}
          />
        ) : null}

        {PaletteSettings === null || inExclusiveMode || !settingsEngaged ? null : (
          <ChunkFailureFallback fallback={null}>
            <Suspense fallback={null}>
              <PaletteSettings
                query={deferredQuery}
                brainPages={searchesShownBrain || brainScope.kind !== 'brain'}
                onChosen={() => onOpenChange(false)}
                onCount={setSettingsCount}
              />
            </Suspense>
          </ChunkFailureFallback>
        )}

        {showNavigation ? (
          <CommandGroup heading={t`Search`}>
            {visibleSearchResults.map((entry) => (
              <NavigationItem
                key={makeOmnibarRecentKey(entry.kind, entry.path)}
                entry={entry}
                query={trimmedDeferredQuery}
                onSelect={() => navigateToEntry(entry)}
              />
            ))}
          </CommandGroup>
        ) : null}
      </CommandList>

      <div
        role="status"
        aria-live="polite"
        className={cn('text-center text-sm', readsUnavailable && 'py-6')}
      >
        {searchSettingUp
          ? t(BRAIN_SETUP_UNAVAILABLE_MESSAGE)
          : readsUnavailable
            ? cloudUnavailableOfflineCopy()
            : null}
      </div>
      {showSearchPreparing ? (
        <div
          className="flex items-center justify-center gap-2 py-6 text-muted-foreground text-sm"
          role="status"
          aria-live="polite"
          data-testid="command-palette-search-preparing"
        >
          <Spinner aria-hidden="true" className="size-4" />
          <Trans>Preparing search</Trans>
        </div>
      ) : null}
      {showSearchLoading && !showNavigation ? (
        <CommandEmpty>
          <Trans>Searching</Trans>
        </CommandEmpty>
      ) : null}

      <SearchHint
        mode={searchAvailable ? footerHintMode : 'files-and-commands'}
        inExclusiveMode={inExclusiveMode}
        paletteModeKind={paletteMode.kind}
        bridge={bridge}
      />
    </CommandDialog>
  );
}
