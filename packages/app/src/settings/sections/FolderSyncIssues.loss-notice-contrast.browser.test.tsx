import { screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test } from 'vitest';
import {
  activityRow,
  folderState,
  installDesktop,
  renderFolderSync,
  uninstallDesktop,
} from '@/components/CloudFolderBadge.test-helper';
import {
  applyTheme,
  THEME_CASES,
  withAppStylesheet,
} from '../../../tests/foundation/theme-cases.test-helper';
import {
  settleAnimations,
  textMeasurement,
} from '../../../tests/foundation/theme-contrast.test-helper';

withAppStylesheet();

afterEach(() => {
  uninstallDesktop();
});

const LOSS_ROW = activityRow({
  id: 'a0',
  path: '',
  kind: 'info',
  at: Date.now() - 60_000,
  reason: 'unsaved-edits-may-be-lost',
  unseen: true,
});

describe.each(THEME_CASES)('in the $id $kind theme', (theme) => {
  test('the unsaved edits notice keeps its text, time and Dismiss readable', async () => {
    applyTheme(theme);
    installDesktop(folderState({ unseen: 1, activity: [LOSS_ROW] }));
    renderFolderSync({ badge: false });
    const notice = await screen.findByTestId('cloud-folder-loss-notice');
    await settleAnimations();

    const [copy, time] = Array.from(notice.querySelectorAll(':scope > span'));
    if (copy === undefined || time === undefined) throw new Error('the notice has no text');
    expect(textMeasurement(copy).ratio).toBeGreaterThanOrEqual(4.5);
    expect(textMeasurement(time).ratio).toBeGreaterThanOrEqual(4.5);
    expect(
      textMeasurement(within(notice).getByTestId('cloud-folder-loss-notice-dismiss')).ratio,
    ).toBeGreaterThanOrEqual(4.5);
  });
});
