import type { Meta, StoryObj } from '@storybook/react-vite';
import { FileTextIcon } from 'lucide-react';
import { BrainIcon } from '@/components/icons/BrainIcon';
import { SettingsEmpty } from './settings-empty';

const meta = {
  title: 'Settings kit/Empty',
  component: SettingsEmpty,
  parameters: {
    layout: 'padded',
    docs: {
      description: {
        component:
          'What a settings list shows before it has anything in it: an icon, a short title and one sentence on what will show up there.',
      },
    },
  },
  args: {
    icon: BrainIcon,
    title: 'No brains yet',
    description: 'Brains in this workspace show up here.',
  },
  argTypes: { icon: { control: false } },
  render: (args) => (
    <div className="max-w-xl">
      <SettingsEmpty {...args} />
    </div>
  ),
} satisfies Meta<typeof SettingsEmpty>;

export default meta;
type Story = StoryObj<typeof meta>;

export const NoBrains: Story = {};

export const NoFiles: Story = {
  args: {
    icon: FileTextIcon,
    title: 'No documents yet',
    description: 'The largest pages and other editable files show up here.',
  },
};
