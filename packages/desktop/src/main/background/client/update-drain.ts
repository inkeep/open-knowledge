import type { HostShutdownCause, HostShutdownReason } from '@inkeep/openknowledge-core/server';

export class BackgroundHostDrainError extends Error {
  readonly reason: HostShutdownReason;
  readonly category: HostShutdownCause;

  constructor(reason: HostShutdownReason, category: HostShutdownCause = 'unexpected') {
    super(
      reason === 'recovery-held'
        ? 'Cloud sync is retaining unsaved edits. The update cannot start.'
        : 'Cloud sync shutdown was not confirmed. The update cannot start.',
    );
    this.name = 'BackgroundHostDrainError';
    this.reason = reason;
    this.category = category;
  }
}
