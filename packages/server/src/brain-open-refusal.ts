import { BrainOperationRefusal } from './brain-request-refusal.ts';
import { BRAIN_BUSY_TYPE } from './brain-work-budget.ts';

export const BRAIN_OPEN_FAILED_TYPE = 'urn:openknowledge:error:brain-open-failed';

export const BRAIN_OPENING_RETRY_AFTER_SECONDS = 2;

export type BrainOpenStage = 'checking' | 'applying' | 'failed';

const DETAILS: Record<BrainOpenStage, { readonly write: string; readonly read: string }> = {
  checking: {
    write:
      "OpenKnowledge is still checking this brain's files, so nothing was applied. Send the same request again in a few seconds.",
    read: "OpenKnowledge is still checking this brain's files and has not loaded this one yet. Send the same request again in a few seconds.",
  },
  applying: {
    write:
      "OpenKnowledge is still saving changes sent while it checked this brain's files, so nothing was applied. Send the same request again in a few seconds.",
    read: "OpenKnowledge is still saving changes sent while it checked this brain's files and has not loaded this one yet. Send the same request again in a few seconds.",
  },
  failed: {
    write:
      "OpenKnowledge's copy of this brain's files doesn't match them, so the brain accepts no changes. Nothing was applied, and the files on disk are unchanged.",
    read: "OpenKnowledge's copy of this brain's files doesn't match them, so it cannot load this file. The files on disk are unchanged.",
  },
};

export class BrainOpenRefusal extends BrainOperationRefusal {
  readonly opening: boolean;
  readonly stage: BrainOpenStage;

  private constructor(stage: BrainOpenStage, detail: string) {
    const opening = stage !== 'failed';
    const type = opening ? BRAIN_BUSY_TYPE : BRAIN_OPEN_FAILED_TYPE;
    super(
      503,
      type,
      opening ? 'The brain is still opening.' : 'The brain did not finish opening.',
      {
        reason: 'unavailable',
        lasting: !opening,
        details: {
          type,
          detail,
          committed: false,
          ...(opening ? { retryAfterSeconds: BRAIN_OPENING_RETRY_AFTER_SECONDS } : {}),
        },
      },
    );
    this.opening = opening;
    this.stage = stage;
  }

  static opening(): BrainOpenRefusal {
    return new BrainOpenRefusal('checking', DETAILS.checking.write);
  }

  static applying(): BrainOpenRefusal {
    return new BrainOpenRefusal('applying', DETAILS.applying.write);
  }

  static failed(): BrainOpenRefusal {
    return new BrainOpenRefusal('failed', DETAILS.failed.write);
  }

  forRead(): BrainOpenRefusal {
    return new BrainOpenRefusal(this.stage, DETAILS[this.stage].read);
  }
}
