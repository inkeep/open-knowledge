import type { AGENT_WRITE_ORIGIN } from './agent-sessions.ts';
import type { ROLLBACK_ORIGIN } from './brain-history.ts';
import type { FILE_WATCHER_ORIGIN } from './external-change.ts';
import type { PairedWriteOrigin } from './server-observers.ts';

type Assignable<X, Y> = X extends Y ? true : never;

const _agentWriteIsPaired: Assignable<typeof AGENT_WRITE_ORIGIN, PairedWriteOrigin> = true;
const _fileWatcherIsPaired: Assignable<typeof FILE_WATCHER_ORIGIN, PairedWriteOrigin> = true;
const _rollbackIsPaired: Assignable<typeof ROLLBACK_ORIGIN, PairedWriteOrigin> = true;

void _agentWriteIsPaired;
void _fileWatcherIsPaired;
void _rollbackIsPaired;

const _missingPairedFlag = {
  source: 'local' as const,
  skipStoreHooks: false,
  context: { origin: 'forgot-the-marker' },
  // @ts-expect-error — `context.paired: true` is required by PairedWriteOrigin
} as const satisfies PairedWriteOrigin;
void _missingPairedFlag;

const _pairedFalseRejected = {
  source: 'local' as const,
  skipStoreHooks: false,
  context: { origin: 'wrong-value', paired: false },
  // @ts-expect-error — `paired: false` violates `paired: true`
} as const satisfies PairedWriteOrigin;
void _pairedFalseRejected;
