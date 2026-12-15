import { expect, test } from 'vitest';
import {
  CHOOSING,
  type ConsentEnding,
  consentEndingInFlight,
  transitionConsentSubmission,
} from './mcp-consent-submission-state';

test.each<ConsentEnding>(['finish', 'skip'])(
  'saving after %s excludes further submits until it is refused',
  (ending) => {
    const saving = transitionConsentSubmission(CHOOSING, { kind: 'ended', ending });
    expect(consentEndingInFlight(saving)).toBe(ending);
    expect(transitionConsentSubmission(saving, { kind: 'ended', ending: 'finish' })).toBe(saving);
    expect(transitionConsentSubmission(saving, { kind: 'ended', ending: 'skip' })).toBe(saving);
    expect(
      consentEndingInFlight(transitionConsentSubmission(saving, { kind: 'save-refused' })),
    ).toBeNull();
  },
);
