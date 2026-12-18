import { brainIdOnWire } from '@inkeep/openknowledge-core/names';
import { act, screen } from '@testing-library/react';
import { expect, test } from 'vitest';
import { z } from 'zod';
import { invalidateChannelResources } from '@/lib/data/resource';
import type { SettingsApiBrainSettingsSeed } from '@/lib/data/settings-api.test-helper';
import {
  deviceBrainIdentity,
  mountSettingsSection,
} from '@/lib/data/settings-section-harness.test-helper';
import { useSettingValue } from '@/settings/root/use-setting';
import { SettingTextEditRow } from './setting-rows';
import { SettingsSectionForm } from './settings-section';

const FOLDER = 'content.attachmentFolderPath';
const BRAIN = deviceBrainIdentity('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69');

function FolderRow() {
  const value = useSettingValue(FOLDER);
  return (
    <SettingsSectionForm
      entry="filesAndLinks.attachments"
      values={{}}
      location="Files and links"
      open={() => {}}
    >
      <SettingTextEditRow
        setting={FOLDER}
        value={value}
        entry="filesAndLinks.attachmentFolder"
        editLabel="Edit folder"
        rule={z.string()}
        issueMessage={(issue) => issue.message}
        intent={(typed) => ({ kind: 'set', value: typed })}
        confirmation={(folder) => `Attachment folder set to ${folder}`}
        failureWords={{
          refused: "You don't have permission to change these settings.",
          hidden: 'This brain is no longer available.',
          unconfirmed: "Couldn't confirm the change. Check the folder before trying again.",
          failed: "Couldn't save the changes. Try again.",
        }}
      />
    </SettingsSectionForm>
  );
}

function mountFolderRow(seed: SettingsApiBrainSettingsSeed) {
  return mountSettingsSection(() => <FolderRow />, {
    brain: BRAIN,
    brainSettings: { [brainIdOnWire(BRAIN)]: seed },
  });
}

test('a standalone text row explains an unusable value and resets its own setting', async () => {
  const h = mountFolderRow({ stored: { [FOLDER]: '{{FILENAME}}' } });
  const edit = await screen.findByRole('button', { name: 'Edit folder' });
  expect(edit).toHaveAccessibleDescription(/The saved value can't be used/);
  await h.user.click(screen.getByRole('button', { name: 'Reset to default Folder' }));
  await h.settled();
  expect(
    h.fake.requests
      .filter(({ operation }) => operation === 'brains.settings.update')
      .map(({ body }) => body),
  ).toEqual([{ reset: [FOLDER] }]);
  expect(screen.queryByRole('button', { name: 'Reset to default Folder' })).toBeNull();
});

test('a standalone text row explains how to nest a misplaced setting', async () => {
  mountFolderRow({ stored: {}, misplaced: [FOLDER] });
  const edit = await screen.findByRole('button', { name: 'Edit folder' });
  expect(edit).toHaveAccessibleDescription(
    /content\.attachmentFolderPath is written as one key.*content: \{ attachmentFolderPath: <value> \}/,
  );
});

test('a text setting under a scalar group shows the repair without an edit or reset', async () => {
  const h = mountFolderRow({ stored: {} });
  await screen.findByRole('button', { name: 'Edit folder' });
  h.fake.replaceEveryAnswer('brains.settings.get', {
    settings: {
      [FOLDER]: {
        value: './{{filename}}.assets',
        source: 'unusable',
        capabilities: { change: { allowed: false, reasons: ['settings_unreadable'] } },
        problem: {
          file: 'config.yml',
          line: 2,
          column: 1,
          message: 'The content group holds a value',
        },
      },
      'validation.links': {
        value: 'on',
        source: 'default',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  });
  act(() => invalidateChannelResources(['settings']));
  const row = await screen.findByRole('group', { name: 'Folder' });
  expect(row).toHaveAccessibleDescription(
    "./{{filename}}.assets The saved value can't be used, so the default is in effect. To change this setting, fix line 2, column 1 of config.yml.",
  );
  expect(screen.queryByRole('button', { name: 'Reset to default Folder' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Edit folder' })).toBeNull();
});
