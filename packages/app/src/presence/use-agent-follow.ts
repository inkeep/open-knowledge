import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { type Dispatch, type SetStateAction, useEffect, useRef, useState } from 'react';
import { pageNameAtAddress } from '@/components/page-address';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { currentRoute } from '@/lib/app-route';
import { docPathFromHash, isSameHash } from '@/lib/doc-hash';
import { agentTooltipName } from './agent-tooltip-name';
import {
  type AgentFollowTarget,
  type FollowedAgentShown,
  isFollowDrivenByChat,
  publishAgentFollow,
  rememberStoppedAgentFollow,
  stopFollowingPerson,
  subscribeToAgentFollowRequests,
} from './follow-target-store';
import { followedAgentPresence } from './followed-agent-presence';
import { FOLLOW_CONNECTION_GRACE_MS } from './use-collaborator-follow';

const UNSEEN_AGENT_COLOR = '#6b7280';

const KEEPS_AGENT_FOLLOW = '[data-presence-badge], [data-follow-pill], [data-agent-thread-root]';

interface UseAgentFollowArgs {
  readonly enabled: boolean;
  readonly systemProvider: HocuspocusProvider | null;
  readonly activeDocName: string | null;
  readonly openDocument: (docName: string) => void;
}

function keepsAgentFollow(event: Event): boolean {
  return event.target instanceof Element && event.target.closest(KEEPS_AGENT_FOLLOW) !== null;
}

function shownAgent({ displayName, icon, principalId }: AgentPresenceEntry): FollowedAgentShown {
  return { displayName, icon, ...(principalId === undefined ? {} : { principalId }) };
}

function sameShown(a: FollowedAgentShown | undefined, b: FollowedAgentShown): boolean {
  return (
    a !== undefined &&
    a.displayName === b.displayName &&
    a.icon === b.icon &&
    a.principalId === b.principalId
  );
}

function endFollow(
  setTarget: Dispatch<SetStateAction<AgentFollowTarget | null>>,
  agentId: string,
  principalId: string | undefined,
  byUser: boolean,
): void {
  if (byUser) rememberStoppedAgentFollow(agentId, principalId);
  setTarget((current) =>
    current?.agentId === agentId && current.principalId === principalId ? null : current,
  );
}

export function useAgentFollow({
  enabled,
  systemProvider,
  activeDocName,
  openDocument,
}: UseAgentFollowArgs): void {
  const [target, setTarget] = useState<AgentFollowTarget | null>(null);
  const openDocumentRef = useRef(openDocument);
  const activeDocNameRef = useRef(activeDocName);
  const openingPageRouteRef = useRef<string | null>(null);
  const ledToRef = useRef<ReadonlyArray<string | null>>([]);
  const lastWriteRef = useRef<string | null>(null);
  const agentId = target?.agentId ?? null;
  const principalId = target?.principalId;

  useEffect(() => {
    openDocumentRef.current = openDocument;
    activeDocNameRef.current = activeDocName;
  }, [openDocument, activeDocName]);

  useEffect(() => () => publishAgentFollow(null), []);
  useEffect(() => {
    if (!enabled) setTarget(null);
  }, [enabled]);
  useEffect(() => {
    publishAgentFollow(
      target
        ? {
            target,
            stop: (byUser) => endFollow(setTarget, target.agentId, target.principalId, byUser),
          }
        : null,
    );
  });

  useEffect(() => {
    if (!enabled) return;
    return subscribeToAgentFollowRequests((request) => {
      const route = currentRoute();
      openingPageRouteRef.current =
        activeDocNameRef.current === null &&
        (pageNameAtAddress(route, currentDocumentIndex()) !== null ||
          docPathFromHash(route) !== null)
          ? route
          : null;
      stopFollowingPerson();
      const entry = followedAgentPresence(
        systemProvider?.awareness,
        request.agentId,
        request.principalId,
      )?.entry;
      setTarget({
        agentId: request.agentId,
        principalId: request.principalId,
        name: request.name ?? agentTooltipName(entry ?? { displayName: '', icon: '' }),
        color: entry?.color ?? UNSEEN_AGENT_COLOR,
        currentDoc: entry?.currentDoc ?? null,
        ...(entry === undefined ? {} : { shown: shownAgent(entry) }),
      });
    });
  }, [enabled, systemProvider]);

  useEffect(() => {
    if (agentId === null) return;
    ledToRef.current = [activeDocNameRef.current];
    lastWriteRef.current = null;
  }, [agentId]);

  useEffect(() => {
    if (agentId === null) return;
    const openingPageRoute = openingPageRouteRef.current;
    if (activeDocName !== null && openingPageRoute !== null) {
      openingPageRouteRef.current = null;
      const route = currentRoute();
      if (
        isSameHash(openingPageRoute, route) ||
        (pageNameAtAddress(openingPageRoute, currentDocumentIndex()) === activeDocName &&
          pageNameAtAddress(route, currentDocumentIndex()) === activeDocName)
      ) {
        ledToRef.current = ledToRef.current.map((docName) => docName ?? activeDocName);
      }
    }
    const led = ledToRef.current.lastIndexOf(activeDocName);
    if (led !== -1) {
      ledToRef.current = ledToRef.current.slice(led);
      return;
    }
    if (isFollowDrivenByChat(agentId)) {
      ledToRef.current = [activeDocName];
      return;
    }
    endFollow(setTarget, agentId, principalId, true);
  }, [activeDocName, agentId, principalId]);

  useEffect(() => {
    if (agentId === null) return;
    const stopUnlessKept = (event: Event) => {
      if (keepsAgentFollow(event)) return;
      endFollow(setTarget, agentId, principalId, true);
    };
    document.addEventListener('pointerdown', stopUnlessKept, true);
    document.addEventListener('wheel', stopUnlessKept, { capture: true, passive: true });
    document.addEventListener('keydown', stopUnlessKept, true);
    return () => {
      document.removeEventListener('pointerdown', stopUnlessKept, true);
      document.removeEventListener('wheel', stopUnlessKept, true);
      document.removeEventListener('keydown', stopUnlessKept, true);
    };
  }, [agentId, principalId]);

  useEffect(() => {
    const awareness = systemProvider?.awareness;
    if (agentId === null || !awareness) return;
    let seen = false;
    let missingTimer: ReturnType<typeof setTimeout> | null = null;
    let navigationTimer: ReturnType<typeof setTimeout> | null = null;
    const clearMissingTimer = () => {
      if (missingTimer === null) return;
      clearTimeout(missingTimer);
      missingTimer = null;
    };
    const refresh = () => {
      const followed = followedAgentPresence(awareness, agentId, principalId);
      if (followed === null) {
        if (seen && missingTimer === null) {
          missingTimer = setTimeout(
            () => endFollow(setTarget, agentId, principalId, false),
            FOLLOW_CONNECTION_GRACE_MS,
          );
        }
        return;
      }
      const { entry, writingDoc: doc } = followed;
      const shown = shownAgent(entry);
      seen = true;
      clearMissingTimer();
      setTarget((current) =>
        current === null ||
        current.agentId !== agentId ||
        current.principalId !== principalId ||
        (current.currentDoc === entry.currentDoc &&
          current.color === entry.color &&
          sameShown(current.shown, shown))
          ? current
          : { ...current, currentDoc: entry.currentDoc, color: entry.color, shown },
      );
      if (isFollowDrivenByChat(agentId)) return;
      if (doc === null) return;
      const write = `${doc}@${entry.docTs ?? 0}`;
      if (write === lastWriteRef.current) return;
      lastWriteRef.current = write;
      if (ledToRef.current.at(-1) !== doc) ledToRef.current = [...ledToRef.current, doc];
      if (doc === activeDocNameRef.current) return;
      if (navigationTimer !== null) clearTimeout(navigationTimer);
      navigationTimer = setTimeout(() => {
        navigationTimer = null;
        openDocumentRef.current(doc);
      }, 0);
    };
    refresh();
    awareness.on('change', refresh);
    return () => {
      awareness.off('change', refresh);
      clearMissingTimer();
      if (navigationTimer !== null) clearTimeout(navigationTimer);
    };
  }, [agentId, principalId, systemProvider]);
}
