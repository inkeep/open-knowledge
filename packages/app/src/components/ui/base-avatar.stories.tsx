import type { Meta, StoryObj } from '@storybook/react-vite';
import { Avatar, AvatarBadge, AvatarFallback } from './base-avatar';

const meta = {
  title: 'Base UI/Avatar',
  component: Avatar,
  args: { size: 'default' },
  argTypes: { size: { control: 'inline-radio', options: ['sm', 'default', 'lg'] } },
  render: (args) => (
    <Avatar {...args}>
      <AvatarFallback>MP</AvatarFallback>
    </Avatar>
  ),
} satisfies Meta<typeof Avatar>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Initials: Story = {};

export const Sizes: Story = {
  render: () => (
    <div className="flex items-center gap-3">
      {(['sm', 'default', 'lg'] as const).map((size) => (
        <Avatar key={size} size={size}>
          <AvatarFallback>MP</AvatarFallback>
        </Avatar>
      ))}
    </div>
  ),
};

export const WithPresence: Story = {
  render: (args) => (
    <div className="flex items-center gap-2">
      <Avatar {...args}>
        <AvatarFallback aria-hidden="true">MP</AvatarFallback>
        <AvatarBadge aria-hidden="true" className="bg-success" />
      </Avatar>
      <div className="text-sm">
        <p className="font-medium">Maya Patel</p>
        <p className="text-muted-foreground">Online</p>
      </div>
    </div>
  ),
};
