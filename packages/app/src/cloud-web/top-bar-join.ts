import { msg } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { type JoinWorkspacesFailure, joinRow } from '@/components/setup/join-row';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { queryClient } from '@/lib/data/query-client';
import { type JoinRow, rowName, rowWorkspaceId } from '@/lib/invitations-for-you';
import { forgetRefusedJoinRow } from '@/lib/invitations-for-you-actions';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast } from '@/lib/toast';
import { openPageThrough, takePlaceInNavigationOrder } from './brain-switch';
import { startSignIn } from './desktop-window/sign-in-action';
import type { ShellRouter } from './router';
import { signInAgain } from './ShellSignedOutNotice';
import { shellAccountApi, shellQueries } from './shell-data';
import { shellWorkspaces } from './shell-lists';

type JoinsInFlight = ReadonlyMap<string, JoinRow>;

interface TopBarJoinState {
  readonly joining: ReadonlyMap<string, JoinsInFlight>;
  readonly failure: JoinWorkspacesFailure | null;
}

const IDLE: TopBarJoinState = { joining: new Map(), failure: null };
const NO_JOINS: JoinsInFlight = new Map();
// precedent #project-scope-as-one-unit app-wide: a workspace join is keyed by account and must outlive the brain switch its waiting page makes
let state = IDLE;
const listeners = new Set<() => void>();

function update(next: TopBarJoinState): void {
  state = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function joinsOf(accountId: string): JoinsInFlight {
  return state.joining.get(accountId) ?? NO_JOINS;
}

function withJoins(accountId: string, joins: JoinsInFlight): TopBarJoinState['joining'] {
  const joining = new Map(state.joining);
  if (joins.size === 0) joining.delete(accountId);
  else joining.set(accountId, joins);
  return joining;
}

function start(accountId: string, row: JoinRow): void {
  const joins = new Map(joinsOf(accountId)).set(rowWorkspaceId(row), row);
  update({ joining: withJoins(accountId, joins), failure: null });
}

function settle(accountId: string, row: JoinRow, failure: JoinWorkspacesFailure | null): void {
  const joins = new Map(joinsOf(accountId));
  joins.delete(rowWorkspaceId(row));
  update({ joining: withJoins(accountId, joins), failure: failure ?? state.failure });
}

export function resetTopBarJoinForTests(): void {
  update(IDLE);
}

export function useTopBarJoins(accountId: string | null): JoinsInFlight {
  return useSyncExternalStore(subscribe, () =>
    accountId === null ? NO_JOINS : joinsOf(accountId),
  );
}

export function useTopBarJoinFailure(): JoinWorkspacesFailure | null {
  return useSyncExternalStore(subscribe, () => state.failure);
}

export function acknowledgeTopBarJoinFailure(failure: JoinWorkspacesFailure): void {
  if (state.failure === failure) update({ ...state, failure: null });
}

function listedAfterJoin(accountId: string, workspaceId: string): boolean {
  const listed = queryClient.getQueryData(shellQueries(accountId).workspaces().queryKey);
  return (
    listed !== undefined &&
    shellWorkspaces(listed).some((workspace) => workspace.workspaceId === workspaceId)
  );
}

const FOCUSABLE = 'button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

function passFocusOn(from: Element): void {
  const scope =
    from.closest('[data-header-overflow-actions]') ?? from.closest('[data-app-header-trailing]');
  if (scope === null) return;
  const controls = [...scope.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(
    (control) => control !== from && control.checkVisibility(),
  );
  const next =
    controls.find(
      (control) => from.compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING,
    ) ?? controls.at(-1);
  next?.focus();
}

function moveFocusOffJoin(row: JoinRow): void {
  const focused = document.activeElement;
  if (focused?.matches(`[data-top-bar-join="${CSS.escape(rowWorkspaceId(row))}"]`))
    passFocusOn(focused);
}

function announceJoined(row: JoinRow): void {
  toast.show({
    title: renderLocalizedMessage(msg({ message: 'You joined {name}.' }), {
      name: renderEntityName(rowName(row)),
    }),
    tone: 'success',
  });
}

function signInFrom(router: ShellRouter): void {
  if ('windowKind' in router.options.context) startSignIn();
  else signInAgain();
}

export async function joinFromTopBar(
  router: ShellRouter,
  accountId: string,
  row: JoinRow,
): Promise<void> {
  if (joinsOf(accountId).has(rowWorkspaceId(row))) return;
  start(accountId, row);
  const order = takePlaceInNavigationOrder(router);
  const result = await joinRow(shellAccountApi(accountId), accountId, row);
  if (result.kind === 'signed-out') {
    settle(accountId, row, null);
    signInFrom(router);
    return;
  }
  const listed = listedAfterJoin(accountId, rowWorkspaceId(row));
  if (result.kind === 'failed' && !listed) {
    if (result.rowGone) {
      moveFocusOffJoin(row);
      void forgetRefusedJoinRow(accountId, row);
    }
    settle(accountId, row, result.failure);
    return;
  }
  if (result.kind === 'joined' && (result.membershipPending || !listed)) {
    if (order.superseded()) announceJoined(row);
    else await openPageThrough(router, { name: rowName(row), href: result.href });
    settle(accountId, row, null);
    return;
  }
  moveFocusOffJoin(row);
  settle(accountId, row, null);
  announceJoined(row);
  void recheckBrainAccess('authorization-changed');
}
