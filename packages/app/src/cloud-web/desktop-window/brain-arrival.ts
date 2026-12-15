import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { withoutDotSegments } from '@inkeep/openknowledge-core/doc-route';
import { type DocumentPath, DocumentPathSchema } from '@inkeep/openknowledge-core/document-path';
import { type BrainIdentity, brainKey } from '@inkeep/openknowledge-core/names';
import {
  type BrainDestination,
  BrainDestinationSchema,
} from '@inkeep/openknowledge-core/shell-bridge';
import { defaultStringifySearch } from '@tanstack/react-router';
import { requestOpenAgentChat } from '@/comments/open-agent-chat';
import { requestCloudFolderOpen } from '@/lib/cloud-folder-state';
import { hashFromDocPath, hashFromFolderPath, hashFromThreadId } from '@/lib/doc-hash';
import { revealEditor } from '@/lib/reveal-editor';
import { pendingReceiveNavStore } from '@/lib/share/pending-receive-nav-store';
import { cloudBrainPath } from '../this-computer-paths';
import type { CloudBrainIdentity } from './brain-route';

export interface CloudBrainSearch {
  readonly server?: string;
  readonly destination?: BrainDestination;
}

export function cloudBrainSearch(
  brain: CloudBrainIdentity,
  destination: BrainDestination | undefined,
): CloudBrainSearch {
  return destination === undefined
    ? { server: brain.server }
    : { server: brain.server, destination };
}

export function readCloudBrainSearch(search: Record<string, unknown>): CloudBrainSearch {
  const destination = BrainDestinationSchema.safeParse(search.destination);
  return {
    ...(typeof search.server === 'string' ? { server: search.server } : {}),
    ...(destination.success ? { destination: destination.data } : {}),
  };
}

export function cloudBrainHref(
  brain: CloudBrainIdentity,
  destination: BrainDestination | undefined,
): string {
  return `${cloudBrainPath(brain.brainId)}${defaultStringifySearch({ ...cloudBrainSearch(brain, destination) })}`;
}

function arrivingPath(path: DocumentPath): DocumentPath {
  const parsed = DocumentPathSchema.safeParse(withoutDotSegments(path));
  return parsed.success ? parsed.data : path;
}

export function arrivalHash(
  brain: BrainIdentity,
  destination: BrainDestination | undefined,
): string | undefined {
  switch (destination?.kind) {
    case undefined:
    case 'agent-session':
    case 'folder-sync':
      return undefined;
    case 'doc':
      return hashFromDocPath(
        arrivingPath(destination.path),
        brain.host === 'cloud' ? destination.anchor : null,
      );
    case 'folder':
      return hashFromFolderPath(withoutDotSegments(destination.folder));
    case 'thread':
      return hashFromThreadId(destination.thread);
  }
}

export function prepareArrival(
  brain: BrainIdentity,
  destination: BrainDestination | undefined,
): void {
  if (destination?.kind !== 'doc' && destination?.kind !== 'folder') return;
  revealEditor();
  if (brain.host === 'cloud') return;
  pendingReceiveNavStore.arm(
    destination.kind === 'doc'
      ? { kind: 'doc', path: arrivingPath(destination.path) }
      : { kind: 'folder', path: withoutDotSegments(destination.folder) },
  );
}

export function finishArrival(
  brain: BrainIdentity,
  destination: BrainDestination | undefined,
): void {
  if (destination?.kind === 'agent-session')
    requestOpenAgentChat(destination.agentSession, brainKey(brain));
  if (destination?.kind === 'folder-sync' && brain.host === 'cloud')
    requestCloudFolderOpen(cloudBrainBaseUrl(brain.server, brain.brainId));
}
