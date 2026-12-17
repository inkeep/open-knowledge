import * as excalidraw from '@excalidraw/excalidraw';
import { CaptureUpdateAction, Excalidraw } from '@excalidraw/excalidraw';
import '@excalidraw/excalidraw/index.css';
import type { HocuspocusProvider } from '@hocuspocus/provider';
import { Trans, useLingui } from '@lingui/react/macro';
import { Clock, FileWarning } from 'lucide-react';
import { type ComponentProps, useEffect, useId, useRef, useState } from 'react';
import type { Awareness } from 'y-protocols/awareness';
import type * as Y from 'yjs';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import { createResizeThrottle } from '@/components/terminal-resize-throttle';
import { Button } from '@/components/ui/base-button';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/base-empty';
import { getAwarenessHeartbeat } from '@/editor/awareness-heartbeat-runtime';
import { buildAwarenessUser } from '@/editor/awareness-user';
import { useAppColorMode } from '@/editor/components/use-app-color-mode';
import { useOptionalDocumentContext } from '@/editor/DocumentContext';
import { useDocumentAccess } from '@/editor/document-access';
import {
  markHumanPresenceActivity,
  registerHumanPresenceActivityPublisher,
} from '@/editor/human-presence-activity';

import {
  displayedCanvasBackground,
  storedCanvasBackground,
} from '@/lib/excalidraw-canvas-background.ts';
import '@/lib/excalidraw-env';
import { excalidrawLangCode } from '@/lib/excalidraw-lang.ts';
import {
  BOARD_ACTIVITY_INTERVAL_MS,
  type BoardPresencePublisher,
  createBoardPresencePublisher,
  followBoardViewport,
  subscribeBoardCollaborators,
} from '@/lib/excalidraw-presence.ts';
import {
  type BoardReading,
  type ExcalidrawScene,
  mergeStoredElements,
  readBoard,
  serializeScene,
} from '@/lib/excalidraw-scene.ts';
import {
  applyExcalidrawSourcePlan,
  excalidrawCanonicalDeltaEqual,
  excalidrawCanonicalElementIds,
  excalidrawRawDeltaEqual,
  excalidrawSourceHasStableElementIdentities,
  isAmbiguousExcalidrawChange,
  planExcalidrawSourceUpdate,
} from '@/lib/excalidraw-source.ts';
import { useSingleFileMode } from '@/lib/single-file-mode';
import { useFollowTarget } from '@/presence/follow-target-store';
import { useIdentity } from '@/presence/identity';
import { type Announce, AnnounceText } from './LiveAnnouncement';

type ExcalidrawProps = ComponentProps<typeof Excalidraw>;
type ExcalidrawImperativeAPI = NonNullable<
  Parameters<NonNullable<ExcalidrawProps['onExcalidrawAPI']>>[0]
>;
type BoardChange = Parameters<NonNullable<ExcalidrawProps['onChange']>>;

interface SceneInput {
  readonly elementsVersion: number;
  readonly appState: BoardChange[1];
  readonly files: BoardChange[2];
}

function onlyCollaboratorsChanged(previous: SceneInput | null, next: SceneInput): boolean {
  if (
    previous === null ||
    previous.elementsVersion !== next.elementsVersion ||
    previous.files !== next.files
  ) {
    return false;
  }
  const before = new Map(Object.entries(previous.appState));
  return Object.entries(next.appState).every(
    ([key, value]) => key === 'collaborators' || before.get(key) === value,
  );
}

interface FocusHandoff {
  current: boolean;
}

export function ExcalidrawDocEditor({
  provider,
  canClaimFocus,
  announce,
}: {
  provider: HocuspocusProvider;
  canClaimFocus: boolean;
  announce: Announce;
}) {
  const ytext = provider.document.getText('source');
  const readOnly = !useDocumentAccess(provider).canEdit;
  const [reading, setReading] = useState<BoardReading>(() =>
    readBoard(excalidraw, ytext.toString()),
  );
  const unreadableRef = useRef(reading.kind === 'unreadable');
  const focusHandoffRef = useRef(false);

  useEffect(() => {
    const reread = () => {
      const next = readBoard(excalidraw, ytext.toString());
      if (next.kind === 'board' && next.repair !== null && !readOnly) {
        applyExcalidrawSourcePlan(ytext, next.repair);
      }
      const wasUnreadable = unreadableRef.current;
      unreadableRef.current = next.kind === 'unreadable';
      if (next.kind === 'unreadable' || wasUnreadable) setReading(next);
    };
    reread();
    ytext.observe(reread);
    return () => ytext.unobserve(reread);
  }, [ytext, readOnly]);

  if (reading.kind === 'unreadable') {
    return (
      <BoardNotice
        kind="unreadable"
        canRestore={!readOnly}
        canClaimFocus={canClaimFocus}
        focusHandoffRef={focusHandoffRef}
        announce={announce}
      />
    );
  }
  return (
    <ExcalidrawBoard
      ytext={ytext}
      awareness={provider.awareness}
      documentPath={provider.configuration.name ?? ''}
      readOnly={readOnly}
      source={reading.source}
      scene={reading.scene}
      canClaimFocus={canClaimFocus}
      focusHandoffRef={focusHandoffRef}
      announce={announce}
    />
  );
}

function ExcalidrawBoard({
  ytext,
  awareness,
  documentPath,
  readOnly,
  source,
  scene,
  canClaimFocus,
  focusHandoffRef,
  announce,
}: {
  ytext: Y.Text;
  awareness: Awareness | null;
  documentPath: string;
  readOnly: boolean;
  source: string;
  scene: ExcalidrawScene;
  canClaimFocus: boolean;
  focusHandoffRef: FocusHandoff;
  announce: Announce;
}) {
  const { t, i18n } = useLingui();
  const colorMode = useAppColorMode();
  const [excalidrawAPI, setExcalidrawAPI] = useState<ExcalidrawImperativeAPI | null>(null);
  const lastSavedRef = useRef<string>(source);
  const lastCanonicalRef = useRef<string>(
    serializeScene(excalidraw, scene.elements, scene.appState, scene.files),
  );
  const storedBackgroundRef = useRef(scene.appState.viewBackgroundColor);
  const writesBlockedRef = useRef(false);
  const [identityWriteBlocked, setIdentityWriteBlocked] = useState(false);
  const identityFocusHandoffRef = useRef(false);
  const sectionRef = useRef<HTMLElement>(null);
  const lastSceneInputRef = useRef<SceneInput | null>(null);
  const identity = useIdentity();
  const documentContext = useOptionalDocumentContext();
  const principal = documentContext?.principal ?? null;
  const systemProvider = documentContext?.systemProvider ?? null;
  const isActiveDocument = documentContext === null || documentContext.activePath === documentPath;
  const followTarget = useFollowTarget();
  const followedTabId =
    followTarget !== null && followTarget.currentDoc === documentPath
      ? followTarget.user.tabId
      : null;
  const presenceRef = useRef<BoardPresencePublisher | null>(null);

  useEffect(() => {
    if (awareness === null) return;
    if (!isActiveDocument) {
      awareness.setLocalState(null);
      return;
    }
    const user = buildAwarenessUser({ principal, identity });
    const publishActivity = (lastActiveAt: number) => {
      awareness.setLocalStateField('lastActiveAt', lastActiveAt);
      systemProvider?.awareness?.setLocalState({
        user,
        humanPresence: { user, currentDoc: documentPath, lastActiveAt },
      });
    };
    const lastActiveAt = Date.now();
    awareness.setLocalState({ user, lastActiveAt });
    publishActivity(lastActiveAt);
    const activity = createResizeThrottle(
      () => publishActivity(Date.now()),
      BOARD_ACTIVITY_INTERVAL_MS,
    );
    const unregisterActivityPublisher = registerHumanPresenceActivityPublisher(documentPath, () =>
      activity.request(),
    );
    const heartbeat = getAwarenessHeartbeat();
    heartbeat.start();
    heartbeat.setAwareness(awareness);
    const publisher = identityWriteBlocked ? null : createBoardPresencePublisher(awareness);
    presenceRef.current = publisher;
    return () => {
      presenceRef.current = null;
      publisher?.dispose();
      activity.cancel();
      unregisterActivityPublisher();
      heartbeat.clearAwareness(awareness);
      awareness.setLocalState(null);
      const systemAwareness = systemProvider?.awareness;
      const systemState = systemAwareness?.getLocalState() as
        | { humanPresence?: { user?: { tabId?: string }; currentDoc?: string } }
        | null
        | undefined;
      if (
        systemState?.humanPresence?.user?.tabId === user.tabId &&
        systemState.humanPresence.currentDoc === documentPath
      ) {
        systemAwareness?.setLocalState(null);
      }
    };
  }, [
    awareness,
    systemProvider,
    documentPath,
    isActiveDocument,
    principal,
    identity,
    identityWriteBlocked,
  ]);

  useEffect(() => {
    if (excalidrawAPI === null) return;
    presenceRef.current?.publishViewport(
      followedTabId === null ? excalidraw.getVisibleSceneBounds(excalidrawAPI.getAppState()) : null,
    );
  }, [excalidrawAPI, followedTabId]);

  useEffect(() => {
    if (awareness === null || excalidrawAPI === null || identityWriteBlocked) return;
    return subscribeBoardCollaborators(awareness, (collaborators) => {
      excalidrawAPI.updateScene({ collaborators, captureUpdate: CaptureUpdateAction.NEVER });
    });
  }, [awareness, excalidrawAPI, identityWriteBlocked]);

  useEffect(() => {
    if (
      awareness === null ||
      excalidrawAPI === null ||
      identityWriteBlocked ||
      followedTabId === null
    ) {
      return;
    }
    return followBoardViewport(awareness, followedTabId, (bounds) =>
      excalidrawAPI.setViewport({ target: bounds, fit: 'contain', animation: false }),
    );
  }, [awareness, excalidrawAPI, identityWriteBlocked, followedTabId]);

  useEffect(() => {
    if (
      !canClaimFocus ||
      identityWriteBlocked ||
      (!focusHandoffRef.current && !identityFocusHandoffRef.current) ||
      sectionRef.current === null
    )
      return;
    focusHandoffRef.current = false;
    identityFocusHandoffRef.current = false;
    sectionRef.current
      .querySelector<HTMLElement>(
        'button:not(:disabled), [role="button"]:not([aria-disabled="true"]), [tabindex="0"]',
      )
      ?.focus();
  }, [canClaimFocus, focusHandoffRef, identityWriteBlocked]);

  useEffect(() => {
    const sync = () => {
      const str = ytext.toString();
      if (str === lastSavedRef.current && !writesBlockedRef.current) return;
      const localAppState = excalidrawAPI?.getAppState() ?? null;
      const next = readBoard(
        excalidraw,
        str,
        localAppState && { ...localAppState, viewBackgroundColor: storedBackgroundRef.current },
      );
      if (next.kind === 'unreadable') {
        writesBlockedRef.current = true;
        console.warn(
          '[ExcalidrawDocEditor] sync: remote snapshot could not be parsed — skipping this update',
        );
        return;
      }
      const { elements, files } = next.scene;
      const { theme: _storedTheme, ...appState } = next.scene.appState;
      const nextCanonical = serializeScene(excalidraw, elements, appState, files);
      if (identityWriteBlocked && excalidrawSourceHasStableElementIdentities(str, nextCanonical)) {
        setIdentityWriteBlocked(false);
      }
      if (excalidrawAPI === null || localAppState === null || identityWriteBlocked) {
        writesBlockedRef.current = true;
        return;
      }
      const previouslyStoredIds = excalidrawCanonicalElementIds(lastCanonicalRef.current);
      lastSavedRef.current = str;
      lastCanonicalRef.current = nextCanonical;
      storedBackgroundRef.current = appState.viewBackgroundColor;
      excalidrawAPI.updateScene({
        elements: mergeStoredElements(
          excalidrawAPI.getSceneElementsIncludingDeleted(),
          elements,
          previouslyStoredIds,
          localAppState,
        ),
        appState: {
          ...appState,
          viewBackgroundColor: displayedCanvasBackground(appState.viewBackgroundColor),
        },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
      const fileValues = Object.values(files);
      if (fileValues.length > 0) excalidrawAPI.addFiles(fileValues);
      writesBlockedRef.current = false;
    };
    sync();
    ytext.observe(sync);
    return () => {
      writesBlockedRef.current = true;
      ytext.unobserve(sync);
    };
  }, [ytext, excalidrawAPI, identityWriteBlocked]);

  const saveChange = (
    elements: BoardChange[0],
    displayedAppState: BoardChange[1],
    files: BoardChange[2],
  ): boolean => {
    if (readOnly || writesBlockedRef.current) return false;
    const storedBackground = storedCanvasBackground(
      displayedAppState.viewBackgroundColor,
      storedBackgroundRef.current,
    );
    storedBackgroundRef.current = storedBackground;
    const displayedBackground = displayedCanvasBackground(storedBackground);
    if (displayedAppState.viewBackgroundColor !== displayedBackground) {
      excalidrawAPI?.updateScene({
        appState: { viewBackgroundColor: displayedBackground },
        captureUpdate: CaptureUpdateAction.NEVER,
      });
    }
    const appState = { ...displayedAppState, viewBackgroundColor: storedBackground };
    const sceneInput = {
      elementsVersion: excalidraw.hashElementsVersion(elements),
      appState,
      files,
    };
    if (onlyCollaboratorsChanged(lastSceneInputRef.current, sceneInput)) return false;
    lastSceneInputRef.current = sceneInput;
    const nextCanonical = serializeScene(excalidraw, elements, appState, files);
    if (nextCanonical === lastCanonicalRef.current) return false;
    if (isAmbiguousExcalidrawChange(ytext.toString(), lastCanonicalRef.current, nextCanonical)) {
      writesBlockedRef.current = true;
      setIdentityWriteBlocked(true);
      return false;
    }
    const sourcePlan = planExcalidrawSourceUpdate(
      ytext.toString(),
      lastCanonicalRef.current,
      nextCanonical,
    );
    if (sourcePlan === undefined) return false;
    const candidate = readBoard(excalidraw, sourcePlan.after);
    if (candidate.kind === 'unreadable') return false;
    const candidateCanonical = serializeScene(
      excalidraw,
      candidate.scene.elements,
      candidate.scene.appState,
      candidate.scene.files,
    );
    if (
      !excalidrawRawDeltaEqual(sourcePlan.after, lastCanonicalRef.current, nextCanonical) ||
      !excalidrawCanonicalDeltaEqual(lastCanonicalRef.current, nextCanonical, candidateCanonical)
    ) {
      return false;
    }
    lastSavedRef.current = sourcePlan.after;
    lastCanonicalRef.current = nextCanonical;
    if (!applyExcalidrawSourcePlan(ytext, sourcePlan)) {
      lastSavedRef.current = ytext.toString();
      const current = readBoard(excalidraw, lastSavedRef.current);
      if (current.kind === 'board') {
        lastCanonicalRef.current = serializeScene(
          excalidraw,
          current.scene.elements,
          current.scene.appState,
          current.scene.files,
        );
      }
    }
    return true;
  };

  const handleChange: NonNullable<ExcalidrawProps['onChange']> = (elements, appState, files) => {
    const presence = presenceRef.current;
    const selectionChanged = presence?.select(Object.keys(appState.selectedElementIds)) ?? false;
    if (followedTabId === null) {
      presence?.publishViewport(excalidraw.getVisibleSceneBounds(appState));
    }
    if (saveChange(elements, appState, files) || selectionChanged) {
      markHumanPresenceActivity(documentPath);
    }
  };

  if (identityWriteBlocked) {
    return (
      <BoardNotice
        kind="ambiguous-identity"
        canRestore={!readOnly}
        canClaimFocus={canClaimFocus}
        focusHandoffRef={identityFocusHandoffRef}
        announce={announce}
      />
    );
  }

  return (
    <section
      ref={sectionRef}
      className="relative flex h-full min-h-0 flex-col bg-background"
      aria-label={t`Excalidraw canvas`}
      data-excalidraw-doc-editor=""
    >
      <div
        className="absolute inset-0 z-0 [&_.UserList-Wrapper]:hidden! [&_.UserList\_\_wrapper]:hidden!"
        onPointerLeave={() => presenceRef.current?.leaveCanvas()}
      >
        <Excalidraw
          onExcalidrawAPI={setExcalidrawAPI}
          initialData={() => {
            const current = readBoard(excalidraw, ytext.toString());
            if (current.kind !== 'board') return null;
            const { appState } = current.scene;
            storedBackgroundRef.current = appState.viewBackgroundColor;
            return {
              ...current.scene,
              appState: {
                ...appState,
                viewBackgroundColor: displayedCanvasBackground(appState.viewBackgroundColor),
              },
            };
          }}
          onChange={handleChange}
          onPointerUpdate={({ pointer, button }) =>
            presenceRef.current?.movePointer(pointer, button)
          }
          viewModeEnabled={readOnly}
          theme={colorMode}
          langCode={excalidrawLangCode(i18n.locale)}
        />
      </div>
    </section>
  );
}

function BoardNotice({
  kind,
  canRestore,
  canClaimFocus,
  focusHandoffRef,
  announce,
}: {
  kind: 'unreadable' | 'ambiguous-identity';
  canRestore: boolean;
  canClaimFocus: boolean;
  focusHandoffRef: FocusHandoff;
  announce: Announce;
}) {
  const { t } = useLingui();
  const title =
    kind === 'unreadable' ? t`This board can't be read` : t`This board needs source repair`;
  const titleId = useId();
  const showsTimeline = !useSingleFileMode();
  const timelineButtonRef = useRef<HTMLButtonElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (!canClaimFocus) return;
    if (showsTimeline) {
      timelineButtonRef.current?.focus();
    } else {
      headingRef.current?.focus();
    }
    focusHandoffRef.current = true;
  }, [showsTimeline, canClaimFocus, focusHandoffRef]);

  return (
    <Empty
      role="region"
      aria-labelledby={titleId}
      data-slot="unreadable-board"
      className="h-full gap-8 p-8"
      onFocusCapture={() => {
        focusHandoffRef.current = canClaimFocus;
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) focusHandoffRef.current = false;
      }}
    >
      <AnnounceText text={title} announce={announce} />
      <EmptyMedia
        variant="icon"
        className="mb-0 size-16 rounded-full border bg-muted/40 text-muted-foreground"
      >
        <FileWarning className="size-9" aria-hidden="true" />
      </EmptyMedia>
      <EmptyHeader className="max-w-md gap-1">
        <EmptyTitle
          render={
            <h2 ref={headingRef} id={titleId} tabIndex={showsTimeline ? undefined : -1}>
              {title}
            </h2>
          }
          className="text-2xl font-normal outline-none"
        />
        <EmptyDescription>
          {kind === 'unreadable' ? (
            showsTimeline && canRestore ? (
              <Trans>
                Its saved text isn't a valid Excalidraw drawing, so it is left as it is. Restore an
                earlier version from the Timeline.
              </Trans>
            ) : (
              <Trans>
                Its saved text isn't a valid Excalidraw drawing, so it is left as it is.
              </Trans>
            )
          ) : showsTimeline ? (
            <Trans>
              Some shapes on this board can't be told apart, so your change wasn't saved. The saved
              board is unchanged. Restore an earlier version from the Timeline.
            </Trans>
          ) : (
            <Trans>
              Some shapes on this board can't be told apart, so your change wasn't saved. The saved
              board is unchanged. To keep editing, fix the board file in a text editor.
            </Trans>
          )}
        </EmptyDescription>
      </EmptyHeader>
      {showsTimeline ? (
        <EmptyContent>
          <Button
            ref={timelineButtonRef}
            variant="default"
            onClick={() => requestDocPanelTab('timeline')}
          >
            <Clock className="size-4" aria-hidden="true" />
            <Trans>Open Timeline</Trans>
          </Button>
        </EmptyContent>
      ) : null}
    </Empty>
  );
}
