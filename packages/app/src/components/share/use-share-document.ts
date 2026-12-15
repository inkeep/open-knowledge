import type { HocuspocusProvider } from '@hocuspocus/provider';
import { knownWorkspaceKind } from '@inkeep/openknowledge-core/public-api-values';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useReducer } from 'react';
import { useFileAccess } from '@/cloud-web/file-access';
import { useCommentDocumentId } from '@/comments/document-id';
import { usePublishDocument } from '@/components/publish/PublishSite';
import { useDocumentContext } from '@/editor/DocumentContext';
import { brainCan } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { everyoneInWorkspaceEdits } from '@/lib/data/raised-access';
import { useResourceQuery } from '@/lib/data/resource';
import {
  brainMembersReadOptions,
  workspaceActiveMembersReadOptions,
} from '@/lib/data/settings-reads';
import { type ListedPerson, pickablePeoplePage } from '@/lib/data/workspace-people';
import { hashFromStudioDocName } from '@/lib/doc-hash';
import {
  documentLink,
  linkForHash,
  useDocumentLinkAddress,
  useDocumentLinkAddressPending,
} from '@/lib/document-link';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { pageAudience } from '@/lib/share/page-audience';
import type { ShareTarget } from '@/lib/share/share-actions';
import { shareMode } from '@/lib/share/share-mode';
import {
  type DirectoryMember,
  documentAccess,
  documentInvitations,
  shareAccountClients,
  shareBrain,
  shareWorkspaces,
} from '@/lib/share/share-reads';
import { useStudioDocNames } from '@/lib/studio-doc-views';
import {
  CLOSED_SHARE_DIALOG,
  SHARE_VIEW,
  type ShareDialogViewEvent,
  type ShareTab,
  shareTabOf,
  transitionShareDialog,
} from './share-dialog-state';

export function useShareDocument(docName: string | null, provider: HocuspocusProvider | null) {
  const { principal } = useDocumentContext();
  const documentId = useCommentDocumentId(provider);
  const [dialog, sendDialog] = useReducer(transitionShareDialog, CLOSED_SHARE_DIALOG);
  const settingUp = usePresentedPendingBrain() !== null;
  const brain = useResourceQuery(shareBrain, { enabled: docName !== null && !settingUp });
  const linkAddress = useDocumentLinkAddress();
  const linkAddressPending = useDocumentLinkAddressPending();
  const file = useFileAccess();
  const mode = shareMode({
    docName,
    file,
    settingUp,
    brain: brain.data,
    brainFailed: brain.isError,
  });
  if (dialog.kind === 'open') {
    if (mode !== 'share') sendDialog({ kind: 'share-access-lost' });
    else if (dialog.docName !== docName) sendDialog({ kind: 'page-left' });
  }
  const open = dialog.kind === 'open' && dialog.docName === docName && mode === 'share';
  const view = dialog.kind === 'open' ? dialog.view : (dialog.lastView ?? SHARE_VIEW);
  const sendView: (event: ShareDialogViewEvent) => void = sendDialog;
  const tab = shareTabOf(view);
  const brainCapabilities = brain.data?.capabilities ?? undefined;
  const canPublish =
    brainCapabilities === undefined ? undefined : brainCan(brainCapabilities, 'delete');
  const publish = usePublishDocument(
    mode === 'share' ? docName : null,
    documentId,
    provider,
    canPublish,
  );

  const openOnPublish = useEffectEvent(() => {
    publish.takeDetails();
    if (docName !== null) sendDialog({ kind: 'opened', docName, tab: 'publish' });
    publish.showTab();
  });

  useEffect(() => {
    if (publish.detailsRequested) openOnPublish();
  }, [publish.detailsRequested]);

  const publishShown = open && tab === 'publish';
  const markShown = useEffectEvent((name: string) => publish.markShown(name));
  const markHidden = useEffectEvent((name: string) => publish.markHidden(name));

  useEffect(() => {
    if (!publishShown || docName === null) return;
    markShown(docName);
    return () => markHidden(docName);
  }, [publishShown, docName]);
  const sharing = mode === 'share' && documentId !== null;
  const access = useResourceQuery(documentAccess, { enabled: sharing }, documentId ?? '');
  const invitations = useResourceQuery(documentInvitations, { enabled: sharing }, documentId ?? '');
  const workspaces = useResourceQuery(shareWorkspaces, { enabled: mode === 'share' });
  const workspace = workspaces.data?.find((entry) => entry.id === brain.data?.workspaceId);
  const workspaceKind =
    workspace === undefined ? null : (knownWorkspaceKind(workspace.kind) ?? null);
  const accountId = mode === 'share' ? (principal?.id ?? null) : null;
  const directoryRead = workspaceActiveMembersReadOptions(shareAccountClients, {
    accountId,
    workspaceId: brain.data?.workspaceId ?? '',
  });
  const directoryReadable = accountId !== null && brain.data !== undefined;
  const directory = useQuery(
    {
      ...directoryRead,
      select: pickablePeoplePage<ListedPerson>,
      enabled: open && directoryReadable,
    },
    queryClient,
  );
  const loadMembers = async (
    freshness: 'cached' | 'fresh',
  ): Promise<readonly DirectoryMember[] | null> => {
    if (!directoryReadable) return null;
    return queryClient
      .query({ ...directoryRead, staleTime: freshness === 'cached' ? 'static' : 0 })
      .then(
        (page) => pickablePeoplePage(page).items,
        () => null,
      );
  };
  const page = pageAudience({
    workspaceKind,
    workspacesPending: workspaces.isPending,
    brainAudience: brain.data?.audience,
    brainCapabilities: brainCapabilities,
    access: access.data,
    invitations: invitations.data,
  });
  const personalWorkspace = page.generalAccessState === 'personal';
  const teamBrain = page.teamBrain;
  const workspaceEdits =
    workspace !== undefined &&
    !personalWorkspace &&
    teamBrain &&
    everyoneInWorkspaceEdits('team', brainCapabilities);
  const brainMembers = useQuery(
    {
      ...brainMembersReadOptions(shareAccountClients, {
        accountId,
        brainId: brain.data?.id ?? '',
      }),
      enabled: open && directoryReadable && teamBrain,
    },
    queryClient,
  );
  const brainRoles =
    teamBrain && brainMembers.data !== undefined
      ? new Map(brainMembers.data.items.map((member) => [member.userId, member.role]))
      : null;
  const brainRolesState: 'not-needed' | 'loading' | 'failed' | 'ready' = !teamBrain
    ? 'not-needed'
    : brainMembers.isError || workspaces.isError
      ? 'failed'
      : brainMembers.data !== undefined && workspaces.data !== undefined
        ? 'ready'
        : 'loading';
  const target: ShareTarget | null =
    brain.data !== undefined && documentId !== null
      ? { brainId: brain.data.id, workspaceId: brain.data.workspaceId, documentId }
      : null;

  const studioDocNames = useStudioDocNames();
  const link =
    docName === null
      ? null
      : studioDocNames.has(docName)
        ? linkForHash(hashFromStudioDocName(docName), linkAddress)
        : documentLink(docName, null, linkAddress);
  const linkToCopy = () => {
    if (link === null) throw new Error('This document has no link to copy');
    return link;
  };

  return {
    docName,
    mode,
    open,
    view,
    sendView,
    setOpen: (next: boolean) => {
      if (next) {
        if (docName !== null) sendDialog({ kind: 'opened', docName, tab: 'share' });
        return;
      }
      if (open && tab === 'publish') publish.hideTab();
      sendDialog({ kind: 'dismissed' });
    },
    tab,
    setTab: (next: ShareTab) => {
      if (next === tab) return;
      if (next === 'publish') publish.showTab();
      else publish.hideTab();
      sendDialog({ kind: 'tab-chosen', tab: next });
    },
    publish,
    target,
    workspaceName: workspace?.name ?? null,
    workspaceKind,
    selfId: accountId,
    ...page,
    workspaceEdits,
    brainRoles,
    brainRolesState,
    brainMembers,
    workspaces,
    access,
    invitations,
    members: directory.data?.items ?? null,
    loadMembers,
    linkToCopy,
    canCopyLink: !linkAddressPending,
  };
}

export type ShareDocumentModel = ReturnType<typeof useShareDocument>;
