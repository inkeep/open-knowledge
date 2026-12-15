import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';
import {
  type CloudServer,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import {
  bindPageAccount,
  endPageAccountChange,
  resetPageAccountForTests,
} from '@/lib/page-account';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  type CommentThreadListCacheScope,
  commentThreadListCacheScope,
} from './comment-thread-list-cache';

export interface CloudPlace {
  readonly accountId: string;
  readonly brainId: string;
  readonly docId: string;
}

export function pageCloudServer(): CloudServer {
  const server = parseCloudServer(location.origin);
  if (server === undefined) throw new Error('the fixture server was refused');
  return server;
}

export function newCloudPlace(): CloudPlace {
  const suffix = crypto.randomUUID().slice(0, 8);
  return {
    accountId: `usr_${suffix}`,
    brainId: crypto.randomUUID(),
    docId: generateResourceId('document'),
  };
}

export function documentThread(docId: string, threadId: string, body?: string): CommentThread {
  const createdAtIso = new Date(1000).toISOString();
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: docId,
    target: { kind: 'document' },
    visibility: 'shared',
    createdBy: { userId: 'usr_author', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: createdAtIso,
    updatedAt: null,
    path: null,
    passage: null,
    messages:
      body === undefined
        ? []
        : [
            {
              brainId: FIXTURE_BRAIN_ID,
              documentId: docId,
              id: `${threadId}-first`,
              threadId,
              createdBy: { userId: 'usr_author', name: '', image: null, email: '' },
              actor: null,
              body,
              resolvedDocuments: [],
              resolvedMentions: [],
              createdAt: createdAtIso,
              updatedAt: null,
            },
          ],
  };
}

export function openCloudPlace(place: CloudPlace): void {
  switchBrainScope({ brainPath: null });
  const brainId = parseCloudBrainId(place.brainId);
  if (brainId === undefined) throw new Error('the fixture brain was refused');
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: pageCloudServer(), accountId: place.accountId },
      workspaceId: 'wsp_cached',
      brainId,
    },
    name: 'Handbook',
  });
  setBrowserBrainId(null);
  setBrowserBrainId(place.brainId);
  bindBrowserBrainPrincipal({
    id: place.accountId,
    displayName: place.accountId,
    displayEmail: '',
    display_name: place.accountId,
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-17T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  endPageAccountChange();
  resetPageAccountForTests();
  bindPageAccount(place.accountId);
}

export function leaveCloudPlaces(): void {
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  endPageAccountChange();
  resetPageAccountForTests();
}

export function openPlaceCacheScope(): CommentThreadListCacheScope {
  const scope = commentThreadListCacheScope();
  if (scope === null) throw new Error('the open brain has no cache scope');
  return scope;
}
