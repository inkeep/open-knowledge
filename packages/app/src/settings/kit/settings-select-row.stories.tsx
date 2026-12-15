import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn, within } from 'storybook/test';
import { useCommittedSetting } from '@/lib/data/use-settings-write';
import { SettingsActionGroup } from './settings-action-row';
import {
  expectSavedNotice,
  pickerLanguages,
  STORY_OUTCOMES,
  type StoryOutcome,
  useStorySettings,
  withSettingsKit,
} from './settings-kit-story';
import { SettingsSection } from './settings-section';
import { SettingsSelectRow } from './settings-select-row';

const SAVED = { language: 'system' };

function LanguageSection({
  outcome,
  viewOnly,
  open,
  onPick,
}: {
  readonly outcome: StoryOutcome;
  readonly viewOnly: boolean;
  readonly open: () => void;
  readonly onPick: (pick: { readonly from: string; readonly to: string }) => void;
}) {
  const { binding } = useStorySettings(SAVED, outcome);
  const language = useCommittedSetting(binding.write, binding.scope, 'language');
  return (
    <div className="max-w-xl">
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
            onPick={onPick}
          />
        </SettingsActionGroup>
      </SettingsSection>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Select row',
  component: LanguageSection,
  subcomponents: { SettingsSelectRow },
  decorators: [withSettingsKit],
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A setting picked from a list. Picking an item saves it; moving through the list with the arrow keys saves on Enter or when focus leaves. Each language is named in its own language. Pick what the story server does under Controls.',
      },
    },
  },
  args: { outcome: 'saves', viewOnly: false, open: fn(), onPick: fn() },
  argTypes: {
    outcome: { control: 'inline-radio', options: STORY_OUTCOMES },
    open: { control: false },
  },
} satisfies Meta<typeof LanguageSection>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const SavesFromList: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('combobox', { name: 'Language' }));
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole('option', { name: 'español' }));
    await expectSavedNotice(canvasElement, 'Language set to español');
  },
};

export const NotSaved: Story = {
  args: { outcome: 'fails' },
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('combobox', { name: 'Language' }));
    const page = within(canvasElement.ownerDocument.body);
    await userEvent.click(await page.findByRole('option', { name: 'français' }));
    await expect(
      await canvas.findByText('Not saved', { selector: '[data-status] span' }, { timeout: 4000 }),
    ).toBeVisible();
  },
};

export const ViewOnly: Story = { args: { viewOnly: true } };
