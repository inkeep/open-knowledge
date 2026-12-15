import { screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import {
  openPersonalSettingsPage,
  PERSONAL_PAGE_HOSTS,
  type PersonalPageHost,
} from './personal-settings-page.test-helper';

const KEPT: Record<PersonalPageHost, string> = {
  'Cloud web': 'in this browser only',
  desktop: 'on this device',
};

test.each(PERSONAL_PAGE_HOSTS)(
  "on %s, Follow the agent's edits says it follows agents and where the choice is kept",
  async (host) => {
    await openPersonalSettingsPage(host, {}, true);

    const follow = await screen.findByRole('switch', { name: "Follow the agent's edits" });

    await expect
      .element(follow)
      .toHaveAccessibleDescription(`Follow agents to their edits, ${KEPT[host]}.`);
  },
);
