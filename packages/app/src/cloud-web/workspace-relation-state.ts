import type { GuestWorkspace, GuestWorkspaceAnswer } from './shared-files';
import type { ListedShellWorkspace } from './shell-lists';

export type WorkspaceRelation =
  | { readonly kind: 'member'; readonly listed: ListedShellWorkspace }
  | { readonly kind: 'guest'; readonly workspace: GuestWorkspace }
  | { readonly kind: 'pending' }
  | { readonly kind: 'list-failed'; readonly error: unknown }
  | { readonly kind: 'guest-failed'; readonly retry: () => void }
  | { readonly kind: 'lost-access' }
  | { readonly kind: 'not-available' };

export type WorkspaceListState =
  | { readonly kind: 'settled' }
  | { readonly kind: 'reading' }
  | { readonly kind: 'failed'; readonly error: unknown };

export function classifyWorkspaceRelation(input: {
  readonly listed: ListedShellWorkspace | null;
  readonly list: WorkspaceListState;
  readonly guest: GuestWorkspaceAnswer;
  readonly seen: boolean;
}): WorkspaceRelation {
  const { listed, list, guest, seen } = input;
  if (listed !== null) return { kind: 'member', listed };
  if (list.kind === 'failed') return { kind: 'list-failed', error: list.error };
  if (list.kind === 'reading') return { kind: 'pending' };
  switch (guest.kind) {
    case 'pending':
      return { kind: 'pending' };
    case 'guest':
      return { kind: 'guest', workspace: guest.workspace };
    case 'failed':
      return { kind: 'guest-failed', retry: guest.retry };
    case 'none':
      return seen ? { kind: 'lost-access' } : { kind: 'not-available' };
  }
}

export function assertNeverWorkspaceRelation(relation: never): never {
  throw new Error(`Unhandled workspace relation: ${JSON.stringify(relation)}`);
}
