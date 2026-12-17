import { LAUNCH_TRIAL_ENDS_AT } from '@inkeep/openknowledge-core/public-api-values';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { PlanBadge, TrialLine } from './WorkspacePlan';

afterEach(cleanup);

describe('plan badge and trial line', () => {
  test('a personal workspace offers Creator Pro free until February 1, 2027, then Creator', () => {
    renderWithI18n(
      <p>
        <PlanBadge name="Creator Pro" kind="personal" />
        <TrialLine trialEndsAt={LAUNCH_TRIAL_ENDS_AT} afterName="Creator" />
      </p>,
    );
    expect(screen.getByTestId('plan-badge').textContent).toBe('Creator Pro');
    expect(screen.getByText('Free until February 1, 2027, then Creator (free).')).toBeTruthy();
  });
});
