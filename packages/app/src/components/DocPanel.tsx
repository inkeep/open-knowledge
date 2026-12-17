import { t } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Clock, Link2, ListTree, MessageSquare, Network } from 'lucide-react';
import { CommentsTab } from '@/comments/CommentsTab';
import { useCommentsAvailable } from '@/comments/provider';
import { LazyPanel } from '@/components/LazySurface';
import { OutlinePanel } from '@/components/OutlinePanel';
import { TimelineLoadingRows } from '@/components/TimelineLoadingRows';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/base-tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { PANE_CARD_TOP_BAR_CLASS } from '@/components/ui/pane-card';
import { Panel, PanelBody, PanelEmpty, PanelHeader, PanelTitle } from '@/components/ui/panel';
import { useDocumentAccess } from '@/editor/document-access';
import { useHasLinkGraph } from '@/lib/brain-capabilities';
import { BRAIN_SETUP_STARTS_MESSAGE } from '@/lib/cloud-connection-copy';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { cn } from '@/lib/utils';

export type PanelTab = 'outline' | 'links' | 'graph' | 'timeline' | 'comments';

export const TABS: { id: PanelTab; icon: typeof ListTree }[] = [
  { id: 'outline', icon: ListTree },
  { id: 'links', icon: Link2 },
  { id: 'graph', icon: Network },
  { id: 'timeline', icon: Clock },
  { id: 'comments', icon: MessageSquare },
];

const SINGLE_FILE_TABS: readonly PanelTab[] = ['outline', 'comments'];

const TABS_OPEN_DURING_SETUP: readonly PanelTab[] = ['outline', 'comments'];

const TAB_CLASS =
  'relative mb-0 h-8 min-w-8 border border-input border-s-0 px-2 py-0 text-muted-foreground first:rounded-s-lg first:border-s last:rounded-e-lg hover:bg-muted hover:text-foreground focus-visible:z-10 data-active:border-input data-active:bg-muted data-active:text-foreground [&_svg:not([class*=size-])]:size-4';

function isPanelTab(value: unknown): value is PanelTab {
  return TABS.some((tab) => tab.id === value);
}

function tabLabel(id: PanelTab): string {
  if (id === 'outline') return t`Outline`;
  if (id === 'links') return t`Links`;
  if (id === 'graph') return t`Graph`;
  if (id === 'comments') return t`Comments`;
  return t`Timeline`;
}

function loadGraphPanelModule() {
  return import('@/components/GraphPanel');
}

const LazyGraphPanel = lazyWithPreload(async () => {
  const mod = await loadGraphPanelModule();
  return { default: mod.GraphPanel };
});

const LinksPanel = lazyWithPreload(
  async () => ({ default: (await import('@/components/LinksPanel')).LinksPanel }),
  { savedForOffline: true },
);

const TimelineContent = lazyWithPreload(
  async () => ({ default: (await import('@/components/TimelinePanel')).TimelineContent }),
  { savedForOffline: true },
);

function TimelineLoading({ onScreen }: { onScreen: boolean }) {
  return (
    <div className="flex h-full flex-col">
      <PanelHeader>
        <PanelTitle>
          <Trans>Timeline</Trans>
        </PanelTitle>
      </PanelHeader>
      {onScreen ? <TimelineLoadingRows /> : null}
    </div>
  );
}

function StartsAfterSetup({ tab }: { tab: PanelTab }) {
  const { t } = useLingui();
  return (
    <Panel>
      <PanelHeader>
        <PanelTitle>{tabLabel(tab)}</PanelTitle>
      </PanelHeader>
      <PanelBody>
        <PanelEmpty>{t(BRAIN_SETUP_STARTS_MESSAGE)}</PanelEmpty>
      </PanelBody>
    </Panel>
  );
}

function preloadTab(tab: PanelTab): void {
  if (tab === 'links') void LinksPanel.preload();
  else if (tab === 'timeline') void TimelineContent.preload();
}

interface DocPanelProps {
  documentPath: string;
  isSourceMode: boolean;
  activeTab: PanelTab;
  onActiveTabChange: (tab: PanelTab) => void;
  isCollapsed?: boolean;
  inCover?: boolean;
  onDestinationComplete?: (target?: HTMLElement) => void;
  onDestinationRequested?: (
    documentPath: string,
    onReady?: () => void,
    completion?: 'synced' | 'navigated',
  ) => void;
}

export function DocPanel({
  documentPath,
  isSourceMode,
  activeTab,
  onActiveTabChange,
  isCollapsed = false,
  inCover = false,
  onDestinationComplete,
  onDestinationRequested,
}: DocPanelProps) {
  const { t } = useLingui();
  const isElectronHost = typeof window !== 'undefined' && window.okDesktop != null;
  const linkGraph = useHasLinkGraph();
  const commentsServed = useCommentsAvailable();
  const { canComment } = useDocumentAccess();
  const settingUp = usePresentedPendingBrain() !== null;
  const commentsAvailable = commentsServed && canComment;
  const singleFile = useSingleFileMode();
  const profileTabs = singleFile ? TABS.filter((tab) => SINGLE_FILE_TABS.includes(tab.id)) : TABS;
  const runtimeTabs = linkGraph
    ? profileTabs
    : profileTabs.filter((tab) => tab.id !== 'links' && tab.id !== 'graph');
  const tabs = commentsAvailable ? runtimeTabs : runtimeTabs.filter((tab) => tab.id !== 'comments');
  const effectiveTab: PanelTab = tabs.some((tab) => tab.id === activeTab) ? activeTab : 'outline';
  const showTabStrip = tabs.length > 1;
  const waitsForSetup = settingUp && !TABS_OPEN_DURING_SETUP.includes(effectiveTab);
  const panelContent = waitsForSetup ? (
    <StartsAfterSetup tab={effectiveTab} />
  ) : (
    <>
      {effectiveTab === 'outline' && (
        <OutlinePanel
          documentPath={documentPath}
          isSourceMode={isSourceMode}
          onNavigated={onDestinationComplete}
        />
      )}
      {effectiveTab === 'links' && (
        <LazyPanel>
          <LinksPanel
            documentPath={documentPath}
            onDestinationRequested={onDestinationRequested}
            onDestinationComplete={onDestinationComplete}
          />
        </LazyPanel>
      )}
      {effectiveTab === 'graph' && (
        <LazyPanel
          loading={
            <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
              <Trans>Loading graph</Trans>
            </div>
          }
        >
          <LazyGraphPanel
            activePath={documentPath}
            onDestinationRequested={onDestinationRequested}
          />
        </LazyPanel>
      )}
      {effectiveTab === 'timeline' && (
        <LazyPanel loading={<TimelineLoading onScreen={!isCollapsed} />}>
          <TimelineContent documentPath={documentPath} onScreen={!isCollapsed} />
        </LazyPanel>
      )}
      {effectiveTab === 'comments' && (
        <CommentsTab
          documentPath={documentPath}
          onScreen={!isCollapsed}
          inCover={inCover}
          onDestinationComplete={onDestinationComplete}
        />
      )}
    </>
  );
  if (!showTabStrip) return <div className="min-h-0 flex-1">{panelContent}</div>;
  return (
    <Tabs
      value={effectiveTab}
      onValueChange={(value) => {
        if (isPanelTab(value)) onActiveTabChange(value);
      }}
      className="contents"
    >
      <div
        data-doc-panel-header=""
        data-electron-drag={isElectronHost ? '' : undefined}
        className={cn(
          PANE_CARD_TOP_BAR_CLASS,
          'flex flex-row items-center justify-center gap-3 px-2',
          isElectronHost && '[-webkit-app-region:drag]',
        )}
      >
        <TabsList
          aria-label={t`Document panels`}
          className={cn('gap-0', isElectronHost && '[-webkit-app-region:no-drag]')}
        >
          {tabs.map(({ id, icon: Icon }) => {
            const label = tabLabel(id);
            return (
              <Tooltip key={id}>
                <TooltipTrigger
                  render={
                    <TabsTrigger
                      value={id}
                      id={`tab-${id}`}
                      aria-controls={id === effectiveTab ? `panel-${id}` : undefined}
                      aria-label={label}
                      className={TAB_CLASS}
                      onPointerEnter={() => preloadTab(id)}
                      onFocus={() => preloadTab(id)}
                    />
                  }
                >
                  <Icon />
                </TooltipTrigger>
                <TooltipContent side="bottom">{label}</TooltipContent>
              </Tooltip>
            );
          })}
        </TabsList>
      </div>
      <TabsContent
        value={effectiveTab}
        id={`panel-${effectiveTab}`}
        tabIndex={-1}
        className="min-h-0 flex-1"
      >
        {panelContent}
      </TabsContent>
    </Tabs>
  );
}
