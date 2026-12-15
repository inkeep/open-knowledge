import {
  type AccountKey,
  accountKey,
  type CloudAccountRef,
  placeKey,
} from '@inkeep/openknowledge-core/names';
import type { Query, QueryClient } from '@tanstack/react-query';

export const DEVICE_ROOT = placeKey({ host: 'device' });

export const SIGNED_IN_SESSION_KEY = [DEVICE_ROOT, 'signed-in'] as const;

// precedent #project-scope-as-one-unit app-wide: the account roots this page has keyed data under, all of which a sign-out removes.
const accountRoots = new Set<string>();

export function accountRoot(account: CloudAccountRef): AccountKey {
  const root = accountKey(account);
  accountRoots.add(root);
  return root;
}

function underAnAccountRoot({ queryKey: [root] }: Query): boolean {
  return typeof root === 'string' && accountRoots.has(root);
}

export type SessionAnswerAtSignOut = 'take-away' | 'keep';

export function endAccountRoots(
  client: QueryClient,
  sessionAnswer: SessionAnswerAtSignOut = 'take-away',
): void {
  const accountData = { predicate: underAnAccountRoot };
  void client.cancelQueries(accountData);
  client.removeQueries(accountData);
  if (sessionAnswer === 'keep') return;
  for (const session of client
    .getQueryCache()
    .findAll({ queryKey: SIGNED_IN_SESSION_KEY, exact: true }))
    session.reset();
}
