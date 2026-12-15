import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { useCommittedSetting } from '@/lib/data/use-settings-write';
import { SettingsActionGroup } from './settings-action-row';
import {
  pickerLanguages,
  STORY_OUTCOMES,
  type StoryOutcome,
  useStorySettings,
  withSettingsKit,
} from './settings-kit-story';
import { SettingsSection } from './settings-section';
import { SettingsSectionLayout, SettingsSectionStack } from './settings-section-layout';
import { SettingsSelectRow } from './settings-select-row';
import { SettingsSwitchRow } from './settings-switch-row';

const SAVED = { language: 'system', wordWrap: true, previewTabs: false };

function PreferenceSections({
  outcome,
  viewOnly,
  open,
}: {
  readonly outcome: StoryOutcome;
  readonly viewOnly: boolean;
  readonly open: () => void;
}) {
  const { binding } = useStorySettings(SAVED, outcome);
  const language = useCommittedSetting(binding.write, binding.scope, 'language');
  const wordWrap = useCommittedSetting(binding.write, binding.scope, 'wordWrap');
  const previewTabs = useCommittedSetting(binding.write, binding.scope, 'previewTabs');
  return (
    <div className="max-w-xl">
      <SettingsSectionStack>
        <SettingsSection
          entry="appearance.languageSection"
          scope={binding.scope}
          values={{ language: typeof language === 'string' ? language : SAVED.language }}
          viewOnly={viewOnly}
          location="Account settings"
          open={open}
        >
          <SettingsActionGroup>
            <SettingsSelectRow
              name="language"
              entry="appearance.language"
              description="Your notes stay in the language you wrote them in"
              binding={binding}
              options={[{ value: 'system', label: 'System' }, ...pickerLanguages()]}
              intent={(next) => ({ language: next })}
            />
          </SettingsActionGroup>
        </SettingsSection>
        <SettingsSection
          entry="appearance.editor"
          scope={binding.scope}
          values={{
            wordWrap: typeof wordWrap === 'boolean' ? wordWrap : SAVED.wordWrap,
            previewTabs: typeof previewTabs === 'boolean' ? previewTabs : SAVED.previewTabs,
          }}
          viewOnly={viewOnly}
          location="Account settings"
          open={open}
        >
          <SettingsActionGroup>
            <SettingsSwitchRow
              name="wordWrap"
              entry="appearance.wordWrap"
              description="Wrap long lines in the markdown source editor"
              binding={binding}
              intent={(next) => ({ wordWrap: next })}
            />
            <SettingsSwitchRow
              name="previewTabs"
              entry="appearance.previewTabs"
              description="Reuse one tab when clicking through the sidebars"
              binding={binding}
              intent={(next) => ({ previewTabs: next })}
            />
          </SettingsActionGroup>
        </SettingsSection>
      </SettingsSectionStack>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Section',
  component: PreferenceSections,
  subcomponents: { SettingsSection, SettingsSectionLayout, SettingsSectionStack },
  decorators: [withSettingsKit],
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'Settings sections stacked on one page, as in account preferences: each section is a title over a group of rows, and each row saves itself. In a section the reader cannot change, each row shows its value as text. Pick what the story server does under Controls.',
      },
    },
  },
  args: { outcome: 'saves', viewOnly: false, open: fn() },
  argTypes: {
    outcome: { control: 'inline-radio', options: STORY_OUTCOMES },
    open: { control: false },
  },
} satisfies Meta<typeof PreferenceSections>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const ViewOnly: Story = { args: { viewOnly: true } };
