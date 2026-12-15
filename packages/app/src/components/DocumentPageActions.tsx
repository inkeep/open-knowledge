import type { HocuspocusProvider } from '@hocuspocus/provider';
import { parseExternalSkillDocName } from '@inkeep/openknowledge-core/constants/cc1';
import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { useLingui } from '@lingui/react/macro';
import { Ellipsis, EllipsisVertical } from 'lucide-react';
import {
  Fragment,
  type ReactNode,
  Suspense,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { AddPropertiesButton } from '@/components/AddPropertiesButton';
import type { SkillToolbarState } from '@/components/SkillToolbarControls';
import type { SlidesToolbarState } from '@/components/SlidesToolbarControls';
import { ToolbarFocusContext, visibleToolbarTrigger } from '@/components/toolbar-focus-context';
import { Button, buttonVariants } from '@/components/ui/base-button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuTrigger,
} from '@/components/ui/base-dropdown-menu';
import { useDocumentAccess } from '@/editor/document-access';
import { tabParts } from '@/editor/editor-tabs';
import type { EditorModeValue } from '@/editor/use-editor-mode.ts';
import { useCoarsePointer } from '@/hooks/use-coarse-pointer';
import { brainCapabilities } from '@/lib/brain-capabilities';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { useDocumentSkill } from '@/lib/studio-doc-views';
import { cn } from '@/lib/utils';
import { useSetting } from '@/settings/root/use-setting';
import { EditorModeToggle } from './EditorModeToggle';
import { FindAction } from './FindAction';
import { FormatJsonAction } from './FormatJsonAction';
import { findEditorKindOf } from './find-editor-kind';
import {
  foldOrder,
  type PageAction,
  type PageActionHost,
  usePageActionFold,
} from './page-action-fold';
import { useAnchoredPageActionPopup } from './page-action-interaction';
import type { PageSharingActions } from './share/DocumentShare';
import { useSlidevPluginStatus } from './slidev-plugin';
import { useDocumentEditorKind } from './use-document-editor-kind';

const SkillToolbarController = lazyWithPreload(async () => ({
  default: (await import('./SkillToolbarControls')).SkillToolbarController,
}));

const SlidesToolbarController = lazyWithPreload(async () => ({
  default: (await import('./SlidesToolbarControls')).SlidesToolbarController,
}));

interface DocumentPageActionsProps {
  header?: HTMLDivElement;
  held?: boolean;
  paneSlot?: PageActionHost['slot'];
  deckSourceOnly?: boolean;
  activeDocName: string;
  activeProvider?: HocuspocusProvider | null;
  isSourceMode: boolean;
  sourceDisabled: boolean;
  onModeChange: (mode: EditorModeValue) => void;
  showAddPropertyButton: boolean;
  onAddProperty: () => void;
  onFind?: () => void;
  sharing?: PageSharingActions;
  renderExport?: (menu: boolean) => ReactNode;
  phone?: boolean;
  panelToggle?: ReactNode;
}

interface ToolbarPresentations {
  skill: SkillToolbarState | null;
  slides: SlidesToolbarState | null;
}

function createToolbarPresentations() {
  let snapshot: ToolbarPresentations = { skill: null, slides: null };
  const listeners = new Set<() => void>();
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    publish: (next: Partial<ToolbarPresentations>) => {
      snapshot = { ...snapshot, ...next };
      for (const listener of listeners) listener();
    },
  };
}

type ToolbarPresentationStore = ReturnType<typeof createToolbarPresentations>;

function SkillPresentation({
  store,
  state,
}: {
  store: ToolbarPresentationStore;
  state: SkillToolbarState;
}) {
  useLayoutEffect(() => {
    store.publish({ skill: state });
  }, [store, state]);
  useLayoutEffect(
    () => () => {
      store.publish({ skill: null });
    },
    [store],
  );
  return null;
}

function SlidesPresentation({
  store,
  state,
}: {
  store: ToolbarPresentationStore;
  state: SlidesToolbarState;
}) {
  useLayoutEffect(() => {
    store.publish({ slides: state });
  }, [store, state]);
  useLayoutEffect(
    () => () => {
      store.publish({ slides: null });
    },
    [store],
  );
  return null;
}

interface ResolvedToolbarProps extends DocumentPageActionsProps {
  canEdit: boolean;
  activeSkill: { scope: SkillScope; name: string } | null;
  activeEditorKind: ReturnType<typeof useDocumentEditorKind>;
  showDocumentAddPropertyButton: boolean;
  showSlides: boolean;
}

export function DocumentPageActions(props: DocumentPageActionsProps) {
  const { canEdit } = useDocumentAccess();
  const activeSkill = useDocumentSkill(props.activeDocName);
  const activeEditorKind = useDocumentEditorKind(props.activeDocName);
  const showDocumentAddPropertyButton =
    canEdit &&
    props.showAddPropertyButton &&
    activeEditorKind !== null &&
    activeEditorKind !== 'text' &&
    activeEditorKind !== 'excalidraw';
  const slidesPluginEnabled = useSetting('slides.enabled').answeredEntry?.value === true;
  const slidesHost = slidesPluginEnabled && brainCapabilities().slideDecks === 'preview';
  const slidevState = useSlidevPluginStatus(slidesHost)?.state;
  const slidevSettled = slidevState === 'ready' || slidevState === 'failed';
  const showSlides = slidesHost && slidevSettled;
  return (
    <ResolvedDocumentPageActions
      key={props.activeDocName}
      {...props}
      canEdit={canEdit}
      activeSkill={activeSkill}
      activeEditorKind={activeEditorKind}
      showDocumentAddPropertyButton={showDocumentAddPropertyButton}
      showSlides={showSlides}
    />
  );
}

function ResolvedDocumentPageActions(props: ResolvedToolbarProps) {
  const [presentations] = useState(createToolbarPresentations);
  const { activeSkill, canEdit, activeProvider, activeDocName } = props;
  const [group, setGroup] = useState<HTMLFieldSetElement | null>(null);
  const resolveActionFocus = () => visibleToolbarTrigger(group, 'download');

  return (
    <ToolbarFocusContext value={resolveActionFocus}>
      <PageActionsLayout
        {...props}
        presentations={presentations}
        group={group}
        setGroup={setGroup}
      />
      {activeSkill && canEdit ? (
        <Suspense fallback={null}>
          <SkillToolbarController
            finalFocus={() =>
              visibleToolbarTrigger(group, 'update') ??
              group?.querySelector<HTMLButtonElement>('[data-action]:not([inert]) button') ??
              null
            }
            scope={activeSkill.scope}
            name={activeSkill.name}
            path={activeSkill.scope === 'project' ? `${activeDocName}.md` : undefined}
          >
            {(state) => <SkillPresentation store={presentations} state={state} />}
          </SkillToolbarController>
        </Suspense>
      ) : null}
      {props.showSlides && activeProvider ? (
        <Suspense fallback={null}>
          <SlidesToolbarController provider={activeProvider}>
            {(state) => <SlidesPresentation store={presentations} state={state} />}
          </SlidesToolbarController>
        </Suspense>
      ) : null}
    </ToolbarFocusContext>
  );
}

function PageActionsLayout({
  header,
  held = false,
  paneSlot,
  deckSourceOnly = false,
  activeDocName,
  activeProvider,
  isSourceMode,
  sourceDisabled,
  onModeChange,
  onAddProperty,
  onFind,
  renderExport,
  phone = false,
  panelToggle,
  sharing,
  group,
  setGroup,
  activeEditorKind,
  showDocumentAddPropertyButton,
  presentations,
}: ResolvedToolbarProps & {
  presentations: ToolbarPresentationStore;
  group: HTMLFieldSetElement | null;
  setGroup: (node: HTMLFieldSetElement | null) => void;
}) {
  const { skill: skillState, slides: slidesState } = useSyncExternalStore(
    presentations.subscribe,
    presentations.getSnapshot,
    presentations.getSnapshot,
  );
  const externalSkill = activeDocName ? parseExternalSkillDocName(activeDocName) : null;
  const editorKindPending = activeEditorKind === null;
  const { t } = useLingui();
  const paneId = header?.dataset.paneActionMount;
  const [menuFocusTarget, setMenuFocusTarget] = useState<HTMLElement | null>(null);
  const moreMenu = useAnchoredPageActionPopup();
  const menuShown = moreMenu.shown;
  const showMode =
    activeEditorKind !== 'text' && activeEditorKind !== 'excalidraw' && !editorKindPending;
  const mode = (menu: boolean) =>
    showMode && (
      <EditorModeToggle
        menu={menu}
        deckSourceOnly={Boolean(activeProvider) && deckSourceOnly}
        isSourceMode={isSourceMode}
        onModeChange={onModeChange}
        sourceDisabled={sourceDisabled}
      />
    );
  const formatJson = (menu: boolean) =>
    activeDocName &&
    activeProvider && (
      <FormatJsonAction
        docName={activeDocName}
        provider={activeProvider}
        menu={menu}
        onFormatted={menu ? setMenuFocusTarget : undefined}
      />
    );
  const coarsePointer = useCoarsePointer();
  const findKind = findEditorKindOf(activeEditorKind);
  const [menuOpenings, setMenuOpenings] = useState(0);
  const find = (menu: boolean) =>
    onFind &&
    activeDocName &&
    findKind && (
      <FindAction
        docName={activeDocName}
        editorKind={findKind}
        offered={coarsePointer}
        menuOpening={menu && menuShown ? menuOpenings : null}
        isSourceMode={isSourceMode}
        menu={menu}
        onFind={onFind}
      />
    );
  const actions: PageAction[] = [
    {
      key: 'share',
      priority: foldOrder.primary,
      inline: sharing?.inline,
      menu: <Fragment key={menuOpenings}>{sharing?.menu}</Fragment>,
    },
    ...(skillState ?? []),
    {
      key: 'slide',
      priority: foldOrder.page,
      inline: slidesState?.renderControls(false),
      menu: slidesState?.renderControls(true),
    },
    {
      key: 'format',
      priority: foldOrder.page,
      inline: formatJson(false),
      menu: formatJson(true),
    },
    {
      key: 'download',
      priority: foldOrder.download,
      inline: renderExport?.(false),
      menu: renderExport?.(true),
    },
    {
      key: 'properties',
      priority: foldOrder.properties,
      inline: !externalSkill && showDocumentAddPropertyButton && (
        <AddPropertiesButton onAddProperty={onAddProperty} />
      ),
      menu: !externalSkill && showDocumentAddPropertyButton && (
        <AddPropertiesButton onAddProperty={onAddProperty} menu />
      ),
    },
  ];
  const findAction: PageAction = {
    key: 'find',
    priority: foldOrder.find,
    inline: find(false),
    menu: find(true),
  };
  const markdown: PageAction = {
    key: 'mode',
    priority: phone ? foldOrder.page : foldOrder.primary,
    inline: mode(false),
    menu: mode(true),
  };
  const all = [...actions, findAction, markdown];
  const fittingFold = usePageActionFold(
    group,
    header ?? group?.parentElement ?? null,
    held || menuShown,
    all,
    activeDocName,
    paneSlot,
  );
  const fold = phone ? Math.max(fittingFold, foldOrder.find) : fittingFold;
  const MoreIcon = phone ? EllipsisVertical : Ellipsis;
  const slot = (action: PageAction) => {
    const hidden = fold >= action.priority;
    return (
      <div
        key={action.key}
        data-action={action.key}
        inert={hidden}
        className={cn(
          'flex w-max shrink-0 items-center gap-1 not-has-[button,a[href],[role=img]]:absolute',
          hidden && 'invisible absolute inset-s-0',
        )}
      >
        {action.inline}
      </div>
    );
  };

  const more = (
    <div
      key="more"
      data-more-width=""
      className={cn('relative flex shrink-0', !fold && 'absolute invisible inset-s-0')}
    >
      {fold ? (
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t`More actions`}
              data-testid="editor-toolbar-overflow"
            />
          }
        >
          <MoreIcon aria-hidden="true" className="size-4" />
          {fold >= foldOrder.primary ? sharing?.publishedDot : null}
        </DropdownMenuTrigger>
      ) : (
        <span className={buttonVariants({ variant: 'ghost', size: 'icon-sm' })} />
      )}
    </div>
  );

  return (
    <DropdownMenu
      modal={false}
      open={moreMenu.open}
      onOpenChange={(open) => {
        if (open) {
          setMenuFocusTarget(null);
          setMenuOpenings((n) => n + 1);
        }
        moreMenu.onOpenChange(open);
      }}
      onOpenChangeComplete={moreMenu.onOpenChangeComplete}
    >
      <fieldset
        ref={setGroup}
        data-testid="editor-toolbar"
        data-document-page-actions=""
        aria-labelledby={paneId ? `editor-pane-${paneId} editor-active-tab-${paneId}` : undefined}
        aria-label={escapeNameForDisplay(tabParts(activeDocName, '').label)}
        className="relative ms-auto flex w-max min-w-0 shrink-0 items-center gap-1 pe-1 not-has-[button]:hidden [&_a]:[-webkit-app-region:no-drag] [&_button]:[-webkit-app-region:no-drag]"
      >
        {actions.map(slot)}
        {phone
          ? [
              slot(findAction),
              slot(markdown),
              panelToggle ? (
                <div key="panel" data-fixed-action="" className="flex shrink-0">
                  {panelToggle}
                </div>
              ) : null,
              more,
            ]
          : [more, slot(findAction), slot(markdown)]}
      </fieldset>
      {fold ? (
        <DropdownMenuContent
          keepMounted
          finalFocus={menuFocusTarget ? () => menuFocusTarget : undefined}
          align="end"
          className="pointer-events-auto min-w-48 max-w-[calc(100vw_-_1rem)]"
        >
          <DropdownMenuGroup>
            {all
              .filter((action) => fold >= action.priority)
              .map((action) => (
                <Fragment key={action.key}>{action.menu}</Fragment>
              ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      ) : null}
    </DropdownMenu>
  );
}
