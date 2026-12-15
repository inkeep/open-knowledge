import { REASON_COPY, type ReasonCopyTable } from './reason-copy';

const { membership_pending: _pending, ...withoutPending } = REASON_COPY;
void _pending;

// @ts-expect-error -- a known reason with no copy is refused.
const _missing = withoutPending satisfies ReasonCopyTable;
void _missing;

const _unknown = {
  ...REASON_COPY,
  // @ts-expect-error -- copy for a reason the core list does not know is refused.
  not_a_reason: () => REASON_COPY.last_owner(),
} satisfies ReasonCopyTable;
void _unknown;

// @ts-expect-error -- the brain role copy is chosen by a brain permission.
void REASON_COPY.insufficient_role('can_fly');

// @ts-expect-error -- an entry is a message to translate, never finished text.
const _finishedText: string = REASON_COPY.last_owner();
void _finishedText;
