import { useLingui } from '@lingui/react/macro';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { LocalBrainDelete } from '@/cloud-web/desktop-window/LocalBrainDelete';
import type { SettingsWritePlace } from '@/lib/data/settings-write-notice';
import { useSettingsWriteRun } from '@/lib/data/use-settings-write';
import {
  SettingsActionGroup,
  SettingsActionRow,
  SettingsRowLabel,
} from '@/settings/kit/settings-action-row';
import { SettingsSectionLayout } from '@/settings/kit/settings-section-layout';
import { SettingsTextEditRowBody } from '@/settings/kit/settings-text-edit-row';
import {
  type LocalBrainRecord,
  localBrainDetailsRun,
  localBrainRecordReadOptions,
} from '@/settings/root/local-brain-record';
import { type BrainSettingsPlace, useSettingsPlace } from '@/settings/root/settings-root';
import { SETTINGS_SEARCH_ENTRIES } from '@/settings/search/settings-search-entries';
import type { BrainGeneralSectionProps } from './BrainGeneralSection';
import { BrainGeneralPlaceholder } from './BrainSectionPlaceholders';
import { useBrainNameField } from './brain-name-field';
import { useDescriptionField } from './description-field';

type LocalBrainGeneralSectionProps = Pick<
  BrainGeneralSectionProps,
  'location' | 'open' | 'unavailable'
>;

export function LocalBrainGeneralSection({
  location,
  open,
  unavailable,
}: LocalBrainGeneralSectionProps) {
  const place = useSettingsPlace();
  const brain = useQuery(localBrainRecordReadOptions(place));
  if (brain.data === undefined) {
    return brain.isError ? (
      unavailable({ retry: () => void brain.refetch() })
    ) : (
      <BrainGeneralPlaceholder local />
    );
  }
  return (
    <>
      <LocalBrainDetails place={place} brain={brain.data} location={location} open={open} />
      {place.brain.host === 'device' && window.okDesktop?.localBrains ? (
        <SettingsSectionLayout entry="brainGeneral.dangerZone">
          <SettingsActionGroup>
            <SettingsActionRow
              entry="brainGeneral.delete"
              action={
                <LocalBrainDelete
                  brainId={place.brain.brainId}
                  name={brain.data.name}
                  folder={brain.data.folder}
                />
              }
            >
              <SettingsRowLabel />
            </SettingsActionRow>
          </SettingsActionGroup>
        </SettingsSectionLayout>
      ) : null}
    </>
  );
}

type RowWrite = (entry: 'brainGeneral.name' | 'brainGeneral.description') => SettingsWritePlace;

function LocalBrainDetails({
  place,
  brain,
  location,
  open,
}: Pick<LocalBrainGeneralSectionProps, 'location' | 'open'> & {
  readonly place: BrainSettingsPlace;
  readonly brain: LocalBrainRecord;
}) {
  const { t } = useLingui();
  const name = useBrainNameField();
  const [editing, setEditing] = useState<'name' | 'description' | null>(null);
  const writeOptions: RowWrite = (entry) => ({
    setting: t(SETTINGS_SEARCH_ENTRIES[entry].label),
    location,
    open,
    failureInPlace: true,
  });
  const nameWrite = useSettingsWriteRun(
    localBrainDetailsRun(place),
    writeOptions('brainGeneral.name'),
  );
  const editingRow = (row: 'name' | 'description') => (shown: boolean) =>
    setEditing(shown ? row : null);
  return (
    <SettingsSectionLayout entry="brainGeneral.details">
      <SettingsActionGroup>
        <SettingsTextEditRowBody
          {...name}
          entry="brainGeneral.name"
          value={brain.name}
          intent={(typed) => ({ name: typed })}
          write={nameWrite}
          editing={editing === 'name'}
          onEditingChange={editingRow('name')}
        />
        {brain.description === undefined ? null : (
          <LocalBrainDescriptionRow
            place={place}
            description={brain.description}
            failureWords={name.failureWords}
            writeOptions={writeOptions}
            editing={editing === 'description'}
            onEditingChange={editingRow('description')}
          />
        )}
      </SettingsActionGroup>
    </SettingsSectionLayout>
  );
}

function LocalBrainDescriptionRow({
  place,
  description,
  failureWords,
  writeOptions,
  editing,
  onEditingChange,
}: {
  readonly place: BrainSettingsPlace;
  readonly description: string;
  readonly failureWords: ReturnType<typeof useBrainNameField>['failureWords'];
  readonly writeOptions: RowWrite;
  readonly editing: boolean;
  readonly onEditingChange: (shown: boolean) => void;
}) {
  const field = useDescriptionField('brain', description);
  const write = useSettingsWriteRun(
    localBrainDetailsRun(place),
    writeOptions('brainGeneral.description'),
  );
  return (
    <SettingsTextEditRowBody
      {...field}
      entry="brainGeneral.description"
      failureWords={failureWords}
      write={write}
      editing={editing}
      onEditingChange={onEditingChange}
    />
  );
}
