import type { CC1Broadcaster } from './cc1-broadcast.ts';

declare const broadcaster: CC1Broadcaster;

// @ts-expect-error notifications are never signalled to every connected user
broadcaster.signal('notifications');

// @ts-expect-error notifications are never signalled to every connected user
broadcaster.signal('notifications', { principalId: 'person' });

// @ts-expect-error a notifications signal names the people it is for
broadcaster.signalPeople('notifications');

// @ts-expect-error project-wide channels keep the signal method
broadcaster.signalPeople('comments', { principalId: 'person' });

broadcaster.signalPeople('notifications', { principalIds: new Set(['person']) });
