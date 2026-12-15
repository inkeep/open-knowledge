import { useRef } from 'react';
import type { SkillFileAttempt } from './brain-api-fetch';
import { getBrainScopeSignal } from './brain-scope';
import { createKeyStillRemembered } from './new-page-create';
import {
  unconfirmedFileChangeGuidance,
  unconfirmedSkillChangeGuidance,
} from './public-api-guidance';
import { showUnconfirmedChange } from './unconfirmed-change-toast';

type WriteAttempt = Pick<SkillFileAttempt, 'idempotencyKey' | 'retry'>;

interface FileWrite {
  readonly owner: object | string;
  readonly selection: string;
  readonly signal: AbortSignal;
  readonly attempt: WriteAttempt;
  firstSentAt: number;
}

export function useFileWriteKey() {
  const pending = useRef(new Map<string, FileWrite>());

  function begin(owner: object | string, selection: string, file = ''): WriteAttempt | null {
    const previous = pending.current.get(file);
    const signal = getBrainScopeSignal();
    if (
      previous?.owner === owner &&
      previous.selection === selection &&
      previous.signal === signal
    ) {
      if (previous.attempt.retry === 'revalidate') {
        previous.firstSentAt = Date.now();
        return previous.attempt;
      }
      if (createKeyStillRemembered(previous.firstSentAt)) return previous.attempt;
      pending.current.delete(file);
      showUnconfirmedChange(
        file === '' ? unconfirmedSkillChangeGuidance() : unconfirmedFileChangeGuidance(),
      );
      return null;
    }
    const attempt = { idempotencyKey: crypto.randomUUID() };
    pending.current.set(file, {
      owner,
      selection,
      signal,
      attempt,
      firstSentAt: Date.now(),
    });
    return attempt;
  }

  function finish(attempt: WriteAttempt, file = '') {
    if (pending.current.get(file)?.attempt === attempt) pending.current.delete(file);
  }

  function settleSkillWrite(
    attempt: WriteAttempt,
    result: { ok: boolean; unsent?: boolean; conflict?: boolean },
  ) {
    if (result.ok || result.conflict) finish(attempt);
    else if (attempt.retry === undefined) attempt.retry = result.unsent ? 'revalidate' : 'replay';
  }

  return { begin, finish, settleSkillWrite };
}
