import { describe, expect, test } from 'vitest';
import {
  FILE_INVITATION_IDLE,
  type FileInvitationOpening,
  type FileInvitationOpeningEvent,
  fileInvitationFailure,
  openingInvitationId,
  transitionFileInvitationOpening,
} from './file-invitation-opening-state';

const OPENING: FileInvitationOpening = { kind: 'opening', invitationId: 'inv_1' };
const FAILED: FileInvitationOpening = { kind: 'failed', message: 'This invitation has expired.' };

describe('transitionFileInvitationOpening', () => {
  const rows: readonly [
    FileInvitationOpening,
    FileInvitationOpeningEvent,
    FileInvitationOpening,
  ][] = [
    [FILE_INVITATION_IDLE, { kind: 'started', invitationId: 'inv_1' }, OPENING],
    [OPENING, { kind: 'opened' }, FILE_INVITATION_IDLE],
    [OPENING, { kind: 'failed', message: 'This invitation has expired.' }, FAILED],
    [OPENING, { kind: 'failed', message: null }, FILE_INVITATION_IDLE],
    [
      FAILED,
      { kind: 'started', invitationId: 'inv_2' },
      { kind: 'opening', invitationId: 'inv_2' },
    ],
    [OPENING, { kind: 'started', invitationId: 'inv_2' }, OPENING],
  ];
  test.each(rows)('%o on %o is %o', (from, event, to) => {
    expect(transitionFileInvitationOpening(from, event)).toEqual(to);
  });
});

describe('what the switcher reads from it', () => {
  const rows: readonly [FileInvitationOpening, string | null, string | null][] = [
    [FILE_INVITATION_IDLE, null, null],
    [OPENING, 'inv_1', null],
    [FAILED, null, 'This invitation has expired.'],
  ];
  test.each(rows)('%o is opening %s and shows failure %s', (opening, id, failure) => {
    expect({ id: openingInvitationId(opening), failure: fileInvitationFailure(opening) }).toEqual({
      id,
      failure,
    });
  });
});
