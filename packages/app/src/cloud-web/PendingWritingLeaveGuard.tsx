import { msg } from '@lingui/core/macro';
import { useBlocker, useRouter } from '@tanstack/react-router';
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { askToLeave } from '@/lib/leave-requests';
import { namedMessage } from '@/lib/named-message';
import {
  type PendingBrainPath,
  pendingBrainAt,
  subscribePendingBrains,
} from '@/lib/pending-brain-record';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { noteNavigationStayed } from './navigation-stays';
import { leavesBrain, shellBrainPath } from './shell-paths';

function unacknowledgedWritingName(accountId: string, path: PendingBrainPath): string | null {
  const record = pendingBrainAt(accountId, path);
  return record !== undefined &&
    (record.phase === 'accepted' || record.phase === 'ready') &&
    record.wroteAt !== null
    ? record.name
    : null;
}

export function PendingWritingLeaveGuard({
  accountId,
  path,
}: {
  accountId: string;
  path: PendingBrainPath;
}) {
  const brainPath = shellBrainPath(path.workspaceAlias, path.alias);
  const read = () => unacknowledgedWritingName(accountId, path);
  const writingName = useSyncExternalStore(subscribePendingBrains, read, read);
  const blocker = useBlocker({
    shouldBlockFn: ({ next }) =>
      leavesBrain(next.pathname, brainPath) && unacknowledgedWritingName(accountId, path) !== null,
    disabled: writingName === null,
    enableBeforeUnload: false,
    withResolver: true,
  });
  const brainName = writingName ?? pendingBrainAt(accountId, path)?.name ?? '';
  const { history } = useRouter();
  const held = blocker.status === 'blocked' ? blocker : null;
  const heldTraversal = useRef<NonNullable<typeof held> | null>(null);
  useEffect(
    () =>
      history.subscribe(() => {
        heldTraversal.current = null;
      }),
    [history],
  );
  const ask = useEffectEvent((navigation: NonNullable<typeof held>) => {
    const traversal = navigation.action !== 'PUSH' && navigation.action !== 'REPLACE';
    if (traversal) heldTraversal.current = navigation;
    return askToLeave({
      title: namedMessage(msg({ message: 'Leave before your writing reaches {brainName}?' }), {
        brainName,
      }),
      description: renderLocalizedMessage(
        msg({
          message:
            "Your writing hasn't reached {brainName} yet. It stays on this device and is added the next time you open {brainName} here.",
        }),
        { brainName: renderEntityName(brainName) },
      ),
      stay: {
        label: renderLocalizedMessage(msg`Stay`),
        run: () => {
          const outstanding = heldTraversal.current;
          heldTraversal.current = null;
          if (traversal && outstanding !== navigation) navigation.proceed();
          else navigation.reset();
          if (!traversal) noteNavigationStayed();
          if (outstanding !== null && outstanding !== navigation) outstanding.reset();
        },
      },
      leave: {
        label: renderLocalizedMessage(msg`Leave`),
        destructive: false,
        run: () => {
          heldTraversal.current = null;
          navigation.proceed();
        },
      },
    });
  });
  useEffect(() => {
    if (held === null) return;
    return ask(held);
  }, [held]);
  return null;
}
