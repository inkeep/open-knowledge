import type { Meta, StoryObj } from '@storybook/react-vite';
import { PersonAvatar } from '@/components/PersonAvatar';
import { PendingPersonAvatar } from '@/components/PersonRow';
import { StoryPersonTag } from './settings-kit-story';
import { SettingsPersonCell } from './settings-person-cell';

const meta = {
  title: 'Settings kit/Person cell',
  component: SettingsPersonCell,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'One person in a members or people list: avatar, name, an optional tag such as You or Invited, and a detail line. A deactivated person is greyed out.',
      },
    },
  },
  args: {
    avatar: (
      <PersonAvatar seed="maya@example.com" name="Maya Okafor" image={null} className="size-7" />
    ),
    name: 'Maya Okafor',
    tag: null,
    detail: 'maya@example.com',
    muted: false,
  },
  argTypes: { avatar: { control: false }, tag: { control: false } },
  render: (args) => (
    <div className="max-w-md">
      <SettingsPersonCell {...args} />
    </div>
  ),
} satisfies Meta<typeof SettingsPersonCell>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Member: Story = {};

export const You: Story = {
  args: { tag: <StoryPersonTag variant="gray">You</StoryPersonTag> },
};

export const Invited: Story = {
  args: {
    avatar: <PendingPersonAvatar email="sam@example.com" />,
    name: 'sam@example.com',
    tag: <StoryPersonTag variant="gray">Invited</StoryPersonTag>,
    detail: 'Invited Nov 3 · Expires Nov 10',
  },
};

export const Expired: Story = {
  args: {
    avatar: <PendingPersonAvatar email="lee@example.com" />,
    name: 'lee@example.com',
    tag: <StoryPersonTag variant="warning">Expired</StoryPersonTag>,
    detail: 'Invited Oct 2 · Expired Oct 9',
  },
};

export const Deactivated: Story = {
  args: {
    avatar: <PersonAvatar seed="lee@example.com" name="Lee Chen" image={null} className="size-7" />,
    name: 'Lee Chen',
    tag: <StoryPersonTag variant="gray">Deactivated</StoryPersonTag>,
    detail: 'lee@example.com',
    muted: true,
  },
};
