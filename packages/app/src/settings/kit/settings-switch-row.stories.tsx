import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn } from 'storybook/test';
import { useCommittedSetting } from '@/lib/data/use-settings-write';
import { SettingsActionGroup } from './settings-action-row';
import {
  expectSavedNotice,
  STORY_OUTCOMES,
  type StoryOutcome,
  useStorySettings,
  withSettingsKit,
} from './settings-kit-story';
import { SettingsSection } from './settings-section';
import { SettingsSwitchRow } from './settings-switch-row';

const SAVED = { wordWrap: true, previewTabs: false };

const STATUS_LINE = { selector: '[data-status] span' };

function EditorSection({
  outcome,
  viewOnly,
  open,
}: {
  readonly outcome: StoryOutcome;
  readonly viewOnly: boolean;
  readonly open: () => void;
}) {
  const { binding } = useStorySettings(SAVED, outcome);
  const wordWrap = useCommittedSetting(binding.write, binding.scope, 'wordWrap');
  const previewTabs = useCommittedSetting(binding.write, binding.scope, 'previewTabs');
  return (
    <div className="max-w-xl">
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
    </div>
  );
}

const meta = {
  title: 'Settings kit/Switch row',
  component: EditorSection,
  subcomponents: { SettingsSwitchRow },
  decorators: [withSettingsKit],
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'An on or off setting. Flipping the switch saves at once: a check appears beside it and a toast confirms, or a line under it says the change was not saved. A reader who cannot change it sees On or Off. Pick what the story server does under Controls.',
      },
    },
  },
  args: { outcome: 'saves', viewOnly: false, open: fn() },
  argTypes: {
    outcome: { control: 'inline-radio', options: STORY_OUTCOMES },
    open: { control: false },
  },
} satisfies Meta<typeof EditorSection>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const SavesOnToggle: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('switch', { name: 'Word wrap' }));
    await expectSavedNotice(canvasElement, 'Word wrap turned off');
  },
};

export const NotSaved: Story = {
  args: { outcome: 'fails' },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('switch', { name: 'Word wrap' }));
    await expect(
      await canvas.findByText('Not saved', STATUS_LINE, { timeout: 4000 }),
    ).toBeVisible();
  },
};

export const NoAnswer: Story = {
  args: { outcome: 'never answers' },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('switch', { name: 'Preview tabs' }));
    await expect(
      await canvas.findByText('There was a problem', STATUS_LINE, { timeout: 6000 }),
    ).toBeVisible();
  },
};

export const ViewOnly: Story = { args: { viewOnly: true } };
