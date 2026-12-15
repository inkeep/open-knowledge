import { act, screen } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  isLinkValidationVisible,
  resetLinkValidationPolicyForTest,
} from '@/editor/link-validation-policy';
import { invalidateChannelResources } from '@/lib/data/resource';
import { mountSettingsSection } from '@/lib/data/settings-section-harness.test-helper';
import { BrainPreferencesSection } from '@/settings/sections/BrainPreferencesSection';
import { LinkValidationVisibility } from './LinkValidationVisibility';

afterEach(() => {
  resetLinkValidationPolicyForTest();
});

async function expectPolicy(label: string, visible: boolean) {
  await vi.waitFor(() => {
    expect(screen.getByRole('combobox', { name: 'Broken internal links' }).textContent).toBe(label);
    expect(isLinkValidationVisible()).toBe(visible);
  });
}

describe('device brain settings control and editor policy share the settings service response', () => {
  test.each([
    ['off', "Don't show", false, 'on', 'Show', true],
    ['on', 'Show', true, 'off', "Don't show", false],
  ] as const)(
    'agrees on saved %s, a control change, and a refreshed saved value',
    async (saved, savedLabel, savedVisible, changed, changedLabel, changedVisible) => {
      const h = mountSettingsSection(
        () => (
          <>
            <LinkValidationVisibility />
            <BrainPreferencesSection
              location="Notes"
              open={() => undefined}
              unavailable={() => <div role="alert">unavailable</div>}
            />
          </>
        ),
        {
          brain: { host: 'device', brainId: 'local' },
          brainSettings: { local: { stored: { 'validation.links': saved } } },
        },
      );

      await expectPolicy(savedLabel, savedVisible);

      await h.user.click(screen.getByRole('combobox', { name: 'Broken internal links' }));
      await h.user.click(await screen.findByRole('option', { name: changedLabel, exact: true }));
      await h.settled();
      await expectPolicy(changedLabel, changedVisible);
      expect(h.fake.brainSettings.get('local')).toMatchObject({
        stored: { 'validation.links': changed },
      });

      h.fake.changeBrainSettings('local', { set: { 'validation.links': saved } });
      act(() => invalidateChannelResources(['settings']));

      await expectPolicy(savedLabel, savedVisible);
    },
  );
});
