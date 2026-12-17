import {
  blockedOnlyBy,
  can,
  readBrainCapabilities,
  whyNot,
} from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import type { UseQueryResult } from '@tanstack/react-query';
import { type ReactNode, Suspense, useEffect, useId, useRef, useState } from 'react';
import { type PanelScope, PanelScopeHeader } from '@/components/PanelScopeHeader';
import { Button } from '@/components/ui/base-button';
import {
  Panel,
  PanelBody,
  PanelEmpty,
  PanelError,
  PanelHeader,
  PanelTitle,
} from '@/components/ui/panel';
import { Spinner } from '@/components/ui/spinner';
import { useVisibleEditorForDoc } from '@/editor/active-editor';
import { useDocumentContext } from '@/editor/DocumentContext';
import { useControlPlane } from '@/lib/brain-capabilities';
import { BRAIN_SETUP_STARTS_MESSAGE } from '@/lib/cloud-connection-copy';
import { useResourceQuery } from '@/lib/data/resource';
import { ResourceError } from '@/lib/data/resource-error';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { type ShareBrainRead, shareBrain } from '@/lib/share/share-reads';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { CommentsAccessNotice } from './CommentsAccessNotice';
import { CommentsAwaitingDocument, useAwaitingRemovals } from './CommentsAwaitingDocument';
import { CommentsLoadingCards } from './CommentsLoadingCards';
import { CommentsPanelBoundary } from './CommentsPanelBoundary';
import { useCommentsAwaitingDocument } from './comment-awaiting-document';
import { useCommentDocumentId } from './document-id';
import { useCommentDocumentSynced } from './document-synced';
import {
  type CommentsAccess,
  type CommentsPanelReadiness,
  CommentsPanelTrackerContext,
  type CommentsTabReadiness,
  deriveCommentsTabReadiness,
  trackCommentsPanel,
  useCommentsPanelState,
} from './machines/panel-readiness';
import { type PrincipalStateKind, principalFailureIsTemporary } from './machines/principal-machine';
import { useCommentsServed } from './provider';
import { consumePendingCommentScope, subscribeCommentScopeRequests } from './reveal-queue';
import type { V1CommentsListScope } from './V1CommentsPanel';

function loadV1CommentsPanel() {
  return lazyWithPreload(async () => {
    const mod = await import('./V1CommentsPanel');
    return { default: mod.V1CommentsPanel };
  });
}

let latestV1CommentsPanel = loadV1CommentsPanel();

function CommentsPanelLoading({
  readiness,
  scopeSwitch,
  awaiting,
}: {
  readiness: Extract<CommentsPanelReadiness, { kind: 'waiting' }>;
  scopeSwitch?: ReactNode;
  awaiting?: ReactNode;
}) {
  const titleId = useId();
  const state = useCommentsPanelState(readiness);
  return (
    <Panel aria-labelledby={titleId} aria-busy="true" tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      {scopeSwitch}
      <PanelBody className="flex flex-col gap-3">
        {awaiting}
        <CommentsLoadingCards />
      </PanelBody>
    </Panel>
  );
}

function CommentsPanelWaitingForSetup({
  readiness,
  awaiting,
}: {
  readiness: Extract<CommentsPanelReadiness, { kind: 'waiting' }>;
  awaiting?: ReactNode;
}) {
  const { t } = useLingui();
  const titleId = useId();
  const state = useCommentsPanelState(readiness);
  return (
    <Panel aria-labelledby={titleId} tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      <PanelBody className="flex flex-col gap-3">
        {awaiting}
        <PanelEmpty>{t(BRAIN_SETUP_STARTS_MESSAGE)}</PanelEmpty>
      </PanelBody>
    </Panel>
  );
}

function CommentsPanelFailed({
  readiness,
  onRetry,
  onFocusMovedAway,
  retrying = false,
  scopeSwitch,
  awaiting,
  children,
}: {
  readiness: Extract<CommentsPanelReadiness, { kind: 'failed' }>;
  onRetry: () => void;
  onFocusMovedAway: () => void;
  retrying?: boolean;
  scopeSwitch?: ReactNode;
  awaiting?: ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  const state = useCommentsPanelState(readiness);
  return (
    <Panel aria-labelledby={titleId} tabIndex={-1} data-comments-state={state}>
      <PanelHeader>
        <PanelTitle id={titleId}>
          <Trans>Comments</Trans>
        </PanelTitle>
      </PanelHeader>
      {scopeSwitch}
      <PanelBody className="flex flex-col items-start gap-2">
        <PanelError role="alert">{children}</PanelError>
        <span role="status" className="sr-only">
          {retrying && (
            <span>
              <Trans>Retrying</Trans>
            </span>
          )}
        </span>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={retrying}
          focusableWhenDisabled
          aria-busy={retrying}
          onClick={onRetry}
          onBlur={(event) => {
            if (event.currentTarget.isConnected) onFocusMovedAway();
          }}
        >
          {retrying && <Spinner aria-hidden="true" />}
          <span>
            <Trans>Try again</Trans>
          </span>
        </Button>
        {awaiting}
      </PanelBody>
    </Panel>
  );
}

function CommentsPanelHidden({
  readiness,
}: {
  readiness: Extract<CommentsPanelReadiness, { kind: 'hidden' }>;
}) {
  useCommentsPanelState(readiness);
  return null;
}

function commentsAccess(access: UseQueryResult<ShareBrainRead>): CommentsAccess {
  if (access.isPending) return 'pending';
  if (
    access.error instanceof ResourceError &&
    access.error.source === 'api' &&
    access.error.status === 403
  )
    return 'no-access';
  if (access.data?.capabilities === null) return 'unconfirmed';
  const capabilities =
    access.data === undefined ? undefined : readBrainCapabilities(access.data.capabilities);
  if (capabilities !== undefined && !can(capabilities, 'comment'))
    return blockedOnlyBy(whyNot(capabilities, 'comment'), 'workspace_read_only')
      ? 'workspace-read-only'
      : 'no-access';
  return access.error === null ? 'granted' : 'unconfirmed';
}

type OpenListScope = V1CommentsListScope & { view: PanelScope };

interface CommentsTabProps {
  documentPath: string;
  onScreen?: boolean;
  inCover?: boolean;
  onDestinationComplete?: (target: HTMLElement) => void;
}

export function CommentsTab({
  documentPath,
  onScreen = true,
  inCover = false,
  onDestinationComplete,
}: CommentsTabProps) {
  const served = useCommentsServed();
  const controlPlane = useControlPlane();
  const { activeProvider, principal, principalState, retryPrincipal, recycleDocument } =
    useDocumentContext();
  const cloud = controlPlane.kind === 'cloud';
  const commentProvider =
    activeProvider?.configuration.name === documentPath ? activeProvider : null;
  const docId = useCommentDocumentId(commentProvider);
  const waitingInBrain = useCommentsAwaitingDocument();
  const waitingHere = waitingInBrain.filter((comment) => comment.documentPath === documentPath);
  const removals = useAwaitingRemovals(waitingInBrain);
  const awaiting = (
    <CommentsAwaitingDocument
      comments={waitingHere}
      removals={removals}
      documentPath={documentPath}
    />
  );
  const awaitingInBrain = (
    <CommentsAwaitingDocument comments={waitingInBrain} removals={removals} />
  );
  const synced = useCommentDocumentSynced(docId === null ? commentProvider : null);
  const settingUp = usePresentedPendingBrain() !== null;
  const access = useResourceQuery(shareBrain, {
    enabled: served === 'served' && cloud && principalState.kind === 'known' && !settingUp,
  });
  const [tracker] = useState(trackCommentsPanel);
  const [requestedScope, setRequestedScope] = useState<PanelScope | null>(null);
  const singleFile = useSingleFileMode();
  const view = singleFile ? 'doc' : (requestedScope ?? 'doc');
  const retainScopeSwitch = inCover && !singleFile && requestedScope !== null;
  const tabRef = useRef<HTMLDivElement>(null);
  const scopeSwitchRef = useRef<HTMLDivElement>(null);
  const focusFrom = useRef<{
    panelKey: string;
    from: Element | null;
    to: 'panel' | 'scope';
  } | null>(null);
  useEffect(() => () => tracker.enter('closed', 'unmounted'), [tracker]);
  const readiness = deriveCommentsTabReadiness({
    served,
    cloud,
    identity: principalState.kind,
    access: settingUp ? 'setting-up' : commentsAccess(access),
    document:
      docId !== null
        ? { kind: 'identified', docId }
        : { kind: synced ? 'synced-without-id' : 'connecting' },
  });
  const brainListInCover =
    inCover &&
    view === 'project' &&
    (readiness.kind === 'waiting' || readiness.kind === 'failed') &&
    readiness.on === 'document';
  const readinessKey = readiness.kind === 'failed' ? `failed:${readiness.on}` : readiness.kind;
  const panelKey = `${readinessKey}:${view}${brainListInCover ? ':list' : ''}`;
  useEffect(() => {
    const repair = focusFrom.current;
    if (repair === null) return;
    const removed = repair.from !== null && !repair.from.isConnected;
    if (repair.panelKey === panelKey && !removed) return;
    focusFrom.current = null;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const target =
      repair.to === 'scope'
        ? scopeSwitchRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]')
        : tabRef.current?.querySelector<HTMLElement>('[data-comments-state]');
    target?.focus();
  });
  const keepFocusOnRetry = (retry: () => void) => () => {
    focusFrom.current = { panelKey, from: document.activeElement, to: 'panel' };
    retry();
  };
  const scopeSwitch = singleFile ? undefined : (
    <div ref={scopeSwitchRef} className="contents">
      <PanelScopeHeader
        scope={view}
        onScopeChange={(scope) => {
          if (inCover && scope !== view)
            focusFrom.current = { panelKey, from: document.activeElement, to: 'scope' };
          setRequestedScope(scope);
        }}
      />
    </div>
  );
  return (
    <CommentsPanelTrackerContext value={tracker}>
      <div
        ref={tabRef}
        className="flex h-full min-h-0 flex-col"
        onFocusCapture={(event) => {
          if (retainScopeSwitch) focusFrom.current = { panelKey, from: event.target, to: 'panel' };
        }}
        onBlurCapture={(event) => {
          const next = event.relatedTarget;
          if (retainScopeSwitch && next && !event.currentTarget.contains(next)) {
            focusFrom.current = null;
          }
        }}
      >
        <TabReadinessView
          readiness={readiness}
          view={view}
          brainListInCover={brainListInCover}
          scopeSwitch={retainScopeSwitch ? scopeSwitch : undefined}
          retryingIdentity={principalState.kind === 'retrying'}
          identityFailureLasts={
            (principalState.kind === 'failed' || principalState.kind === 'retrying') &&
            !principalFailureIsTemporary(principalState.reason)
          }
          onRetryIdentity={keepFocusOnRetry(retryPrincipal)}
          onRecycleDocument={keepFocusOnRetry(() => recycleDocument(documentPath))}
          onRetryFocusMovedAway={() => {
            focusFrom.current = null;
          }}
          awaiting={awaiting}
          renderOpen={(listScope) => (
            <OpenCommentsPanel
              listScope={listScope}
              documentPath={documentPath}
              onScreen={onScreen}
              allowUnopenedEdit={inCover}
              principalId={principal?.id ?? null}
              principalReadiness={principalState.kind}
              scopeSwitch={scopeSwitch}
              onScopeRequest={setRequestedScope}
              onDestinationComplete={onDestinationComplete}
              awaiting={awaiting}
              awaitingInBrain={awaitingInBrain}
              waitingHere={waitingHere.length > 0}
              waitingInBrain={waitingInBrain.length > 0}
            />
          )}
        />
      </div>
    </CommentsPanelTrackerContext>
  );
}

function TabReadinessView({
  readiness,
  view,
  brainListInCover,
  scopeSwitch,
  retryingIdentity,
  identityFailureLasts,
  onRetryIdentity,
  onRecycleDocument,
  onRetryFocusMovedAway,
  awaiting,
  renderOpen,
}: {
  readiness: CommentsTabReadiness;
  view: PanelScope;
  brainListInCover: boolean;
  scopeSwitch?: ReactNode;
  retryingIdentity: boolean;
  identityFailureLasts: boolean;
  onRetryIdentity: () => void;
  onRecycleDocument: () => void;
  onRetryFocusMovedAway: () => void;
  awaiting: ReactNode;
  renderOpen: (listScope: OpenListScope) => ReactNode;
}) {
  if (brainListInCover) return renderOpen({ docId: null, view: 'project' });
  switch (readiness.kind) {
    case 'hidden':
      return <CommentsPanelHidden readiness={readiness} />;
    case 'waiting':
      return readiness.on === 'setup' ? (
        <CommentsPanelWaitingForSetup readiness={readiness} awaiting={awaiting} />
      ) : (
        <CommentsPanelLoading
          readiness={readiness}
          scopeSwitch={readiness.on === 'document' ? scopeSwitch : undefined}
          awaiting={awaiting}
        />
      );
    case 'refused':
      return <CommentsAccessNotice why={readiness.why} />;
    case 'failed':
      switch (readiness.on) {
        case 'identity':
          return (
            <CommentsPanelFailed
              readiness={readiness}
              onRetry={onRetryIdentity}
              onFocusMovedAway={onRetryFocusMovedAway}
              retrying={retryingIdentity}
            >
              {identityFailureLasts ? (
                <Trans>Comments couldn’t confirm your account.</Trans>
              ) : (
                <Trans>Comments are temporarily unavailable.</Trans>
              )}
            </CommentsPanelFailed>
          );
        case 'document':
          return (
            <CommentsPanelFailed
              readiness={readiness}
              onRetry={onRecycleDocument}
              onFocusMovedAway={onRetryFocusMovedAway}
              scopeSwitch={scopeSwitch}
              awaiting={awaiting}
            >
              <Trans>Comments are waiting for the document to finish connecting.</Trans>
            </CommentsPanelFailed>
          );
        default: {
          const unhandled: never = readiness;
          return unhandled;
        }
      }
    case 'open':
      return renderOpen({ docId: readiness.docId, view });
    default: {
      const unhandled: never = readiness;
      return unhandled;
    }
  }
}

function OpenCommentsPanel({
  listScope,
  documentPath,
  onScreen,
  allowUnopenedEdit,
  principalId,
  principalReadiness,
  scopeSwitch,
  onScopeRequest,
  onDestinationComplete,
  awaiting,
  awaitingInBrain,
  waitingHere,
  waitingInBrain,
}: {
  listScope: OpenListScope;
  documentPath: string;
  onScreen: boolean;
  allowUnopenedEdit: boolean;
  principalId: string | null;
  principalReadiness: PrincipalStateKind;
  scopeSwitch?: ReactNode;
  onScopeRequest: (scope: PanelScope) => void;
  onDestinationComplete?: (target: HTMLElement) => void;
  awaiting: ReactNode;
  awaitingInBrain: ReactNode;
  waitingHere: boolean;
  waitingInBrain: boolean;
}) {
  const editor = useVisibleEditorForDoc(documentPath);
  const [LazyV1CommentsPanel, setLazyV1CommentsPanel] = useState(() => latestV1CommentsPanel);
  const scope = listScope.view;
  useEffect(() => {
    const pending = consumePendingCommentScope();
    if (pending !== null) onScopeRequest(pending);
    return subscribeCommentScopeRequests(onScopeRequest);
  }, [onScopeRequest]);
  return (
    <CommentsPanelBoundary
      onRetry={() => {
        latestV1CommentsPanel = loadV1CommentsPanel();
        setLazyV1CommentsPanel(() => latestV1CommentsPanel);
      }}
    >
      <Suspense
        fallback={
          <CommentsPanelLoading
            readiness={{ kind: 'waiting', on: 'panel-code' }}
            scopeSwitch={scopeSwitch}
            awaiting={scope === 'doc' ? awaiting : awaitingInBrain}
          />
        }
      >
        <LazyV1CommentsPanel
          {...listScope}
          documentPath={documentPath}
          onScreen={onScreen}
          allowUnopenedEdit={allowUnopenedEdit}
          editor={editor}
          principalId={principalId}
          principalReadiness={principalReadiness}
          scopeSwitch={scopeSwitch}
          onDestinationComplete={onDestinationComplete}
          awaiting={scope === 'doc' ? awaiting : awaitingInBrain}
          awaitingShown={scope === 'doc' ? waitingHere : waitingInBrain}
        />
      </Suspense>
    </CommentsPanelBoundary>
  );
}
