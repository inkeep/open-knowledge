import { describe, expect, test } from 'vitest';
import { ARRIVAL_REASONS, readArrivalReason, workspaceArrivalPath } from './workspace-arrival';

describe('the arrival a workspace address names', () => {
  test.each(ARRIVAL_REASONS)('reads back the %s arrival its own address writes', (reason) => {
    const search = Object.fromEntries(
      new URL(workspaceArrivalPath('wsp_new', reason), 'https://cloud.example.test').searchParams,
    );
    expect(readArrivalReason(search)).toBe(reason);
  });

  test('builds the workspace-by-id address with the arrival', () => {
    expect(workspaceArrivalPath('wsp_new', 'created')).toBe(
      '/~/workspaces/wsp_new?arrival=created',
    );
  });

  test.each([
    { search: {}, reason: null },
    { search: { arrival: 'teleported' }, reason: null },
    { search: { arrival: true }, reason: null },
    { search: { invitationAccepted: true }, reason: 'invited' },
    { search: { invitationAccepted: 'true' }, reason: null },
    { search: { arrival: 'joined', invitationAccepted: true }, reason: 'joined' },
  ])('reads $search as $reason', ({ search, reason }) => {
    expect(readArrivalReason(search)).toBe(reason);
  });
});
