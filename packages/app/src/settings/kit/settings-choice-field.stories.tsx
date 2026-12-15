import { useLingui } from '@lingui/react/macro';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn } from 'storybook/test';
import { ModeCardArt, ModeCardCaption } from '@/components/mode-card-art';
import { THEME_MODE_OPTIONS } from '@/components/theme-mode-options';
import { useCommittedSetting } from '@/lib/data/use-settings-write';
import { useModeCards } from '@/lib/use-mode-cards';
import { type SettingsChoice, SettingsChoiceField } from './settings-choice-field';
import {
  expectSavedNotice,
  STORY_OUTCOMES,
  type StoryOutcome,
  useStorySettings,
  withSettingsKit,
} from './settings-kit-story';
import { SettingsSection } from './settings-section';

const SAVED = { links: 'on', theme: 'system' };

const LINK_CHOICES: readonly SettingsChoice[] = [
  { value: 'off', label: "Don't show" },
  { value: 'on', label: 'Show' },
];

function textOf(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function ChoiceSettings({
  outcome,
  presentation,
  viewOnly,
}: {
  readonly outcome: StoryOutcome;
  readonly presentation: 'segmented' | 'cards';
  readonly viewOnly: boolean;
}) {
  const { t } = useLingui();
  const modeCards = useModeCards();
  const { binding } = useStorySettings(SAVED, outcome);
  const links = useCommittedSetting(binding.write, binding.scope, 'links');
  const theme = useCommittedSetting(binding.write, binding.scope, 'theme');
  const themeChoices: readonly SettingsChoice[] = THEME_MODE_OPTIONS.map(
    ({ value, label, Icon }) => {
      const card = modeCards[value];
      return {
        value,
        label: t(label),
        icon: <Icon aria-hidden="true" className="size-3.5 text-muted-foreground" />,
        preview: <ModeCardArt art={card.art} />,
        caption: <ModeCardCaption caption={card.caption} notices={card.notices} />,
        description: card.description,
      };
    },
  );
  return (
    <div className="max-w-xl">
      <SettingsSection
        entry="filesAndLinks.contentRules"
        hideTitle
        scope={binding.scope}
        values={{
          links: textOf(links, SAVED.links),
          theme: textOf(theme, SAVED.theme),
        }}
        viewOnly={viewOnly}
        location={presentation === 'cards' ? 'Account settings' : 'Brain settings'}
        open={fn()}
      >
        {presentation === 'segmented' ? (
          <SettingsChoiceField
            name="links"
            entry="filesAndLinks.brokenLinks"
            description="How links to missing pages and files are reported"
            binding={binding}
            choices={LINK_CHOICES}
            intent={(next) => ({ links: next })}
          />
        ) : null}
        {presentation === 'cards' ? (
          <SettingsChoiceField
            name="theme"
            entry="appearance.theme"
            description="Light, dark, or follow the OS"
            binding={binding}
            presentation="cards"
            choices={themeChoices}
            intent={(next) => ({ theme: next })}
          />
        ) : null}
      </SettingsSection>
    </div>
  );
}

const meta = {
  title: 'Settings kit/Choice field',
  component: ChoiceSettings,
  subcomponents: { SettingsChoiceField },
  decorators: [withSettingsKit],
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'A choice setting shown as segmented buttons or as cards, as the theme picker is. A click saves at once; the arrow keys move the choice, which saves on Enter or when focus leaves the group. Pick what the story server does under Controls.',
      },
    },
  },
  args: { outcome: 'saves', presentation: 'segmented', viewOnly: false },
  argTypes: {
    outcome: { control: 'inline-radio', options: STORY_OUTCOMES },
    presentation: { control: 'inline-radio', options: ['segmented', 'cards'] },
  },
} satisfies Meta<typeof ChoiceSettings>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Segmented: Story = {};

export const Cards: Story = { args: { presentation: 'cards' } };

export const SavesOnClick: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('radio', { name: "Don't show" }));
    await expectSavedNotice(canvasElement, "Broken internal links set to Don't show");
  },
};

export const NotSaved: Story = {
  args: { outcome: 'fails' },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(canvas.getByRole('radio', { name: "Don't show" }));
    await expect(
      await canvas.findByText('Not saved', { selector: '[data-status] span' }, { timeout: 4000 }),
    ).toBeVisible();
  },
};

export const ViewOnly: Story = { args: { viewOnly: true } };
