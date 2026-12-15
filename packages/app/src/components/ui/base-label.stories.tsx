import type { Meta, StoryObj } from '@storybook/react-vite';
import { Checkbox } from './base-checkbox';
import { Label } from './base-label';
import { Input } from './input';

const meta = {
  title: 'Base UI/Label',
  component: Label,
} satisfies Meta<typeof Label>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ForAField: Story = {
  render: (args) => (
    <div className="flex w-64 flex-col gap-2">
      <Label {...args} htmlFor="story-name">
        Display name
      </Label>
      <Input id="story-name" defaultValue="Jane Doe" />
    </div>
  ),
};

export const AroundACheckbox: Story = {
  render: (args) => (
    <Label {...args} className="font-normal">
      <Checkbox defaultChecked />
      Email me about comments
    </Label>
  ),
};

export const DisabledPeer: Story = {
  render: (args) => (
    <div className="flex items-center gap-2">
      <Checkbox id="story-disabled" disabled />
      <Label {...args} htmlFor="story-disabled">
        Not available on this plan
      </Label>
    </div>
  ),
};
