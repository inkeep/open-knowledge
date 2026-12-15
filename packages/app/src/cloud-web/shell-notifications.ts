import { isBrainSubjectKind } from '@inkeep/openknowledge-core/notifications-api';
import { brainAddressOfRoute } from '@/lib/app-route';
import { hashFromThreadId } from '@/lib/doc-hash';
import type { InboxEntry } from '@/notifications/inbox-entries';
import { type SharedFileTarget, sharedFileHref, sharedFileTarget } from './shared-file-target';
import type { SharedFile } from './shared-files';
import {
  matchesShellBrain,
  type ShellBrain,
  type ShellBrainIdentity,
  type ShellWorkspace,
} from './shell-lists';
import { shellBrainPath, workspaceHomePath, workspaceSettingsPath } from './shell-paths';

export type ShellBellDestination =
  | { readonly kind: 'open-project'; readonly href: string; readonly route: string }
  | {
      readonly kind: 'switch';
      readonly href: string;
      readonly brain: Pick<ShellBrain, 'alias' | 'name'>;
      readonly hash: string | undefined;
    }
  | {
      readonly kind: 'shared-file';
      readonly href: string;
      readonly target: SharedFileTarget;
      readonly name: string;
    }
  | ShellBellPage;

export interface ShellBellPage {
  readonly kind: 'page';
  readonly page: 'home' | 'members';
  readonly href: string;
}

export interface ShellOpenBrain {
  readonly path: string;
  readonly identity: ShellBrainIdentity;
}

function brainHref(workspace: ShellWorkspace, brain: ShellBrain, hash: string): string {
  return brainAddressOfRoute(shellBrainPath(workspace.alias, brain.alias), hash);
}

function sharedFileDestination(
  documentId: string,
  sharedFiles: readonly SharedFile[],
): ShellBellDestination | null {
  const file = sharedFiles.find((candidate) => candidate.id === documentId);
  const target = file === undefined ? null : sharedFileTarget(file.url);
  if (file === undefined || target === null) return null;
  return {
    kind: 'shared-file',
    href: sharedFileHref(target),
    target,
    name: file.title,
  };
}

export function shellBellDestination(
  entry: Pick<InboxEntry, 'subject' | 'brainId'>,
  {
    workspace,
    brains,
    openBrain,
    sharedFiles,
  }: {
    readonly workspace: ShellWorkspace;
    readonly brains: readonly ShellBrain[] | null;
    readonly openBrain: ShellOpenBrain | null;
    readonly sharedFiles: readonly SharedFile[];
  },
): ShellBellDestination | null {
  const { subject } = entry;
  if (subject === null) return null;
  if (subject.kind === 'workspace')
    return { kind: 'page', page: 'home', href: workspaceHomePath(workspace.alias) };
  if (subject.kind === 'invitation' || subject.kind === 'member')
    return {
      kind: 'page',
      page: 'members',
      href: workspaceSettingsPath(workspace.alias, 'members'),
    };
  if (subject.kind === 'document') return sharedFileDestination(subject.id, sharedFiles);
  if (subject.kind !== 'comment_thread' && !isBrainSubjectKind(subject.kind)) return null;
  const brain = brains?.find((candidate) => candidate.brainId === entry.brainId);
  if (brain === undefined) return null;
  const hash = subject.kind === 'comment_thread' ? hashFromThreadId(subject.id) : undefined;
  if (hash !== undefined && openBrain !== null && matchesShellBrain(brain, openBrain.identity))
    return {
      kind: 'open-project',
      href: brainAddressOfRoute(openBrain.path, hash),
      route: hash,
    };
  return { kind: 'switch', href: brainHref(workspace, brain, hash ?? ''), brain, hash };
}
