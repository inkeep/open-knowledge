import type { Meta, StoryObj } from '@storybook/react-vite';
import { Bold, Pin } from 'lucide-react';
import { expect, fn } from 'storybook/test';
import { Toggle } from './base-toggle';

const meta = {
  title: 'Base UI/Toggle',
  component: Toggle,
  args: { 'aria-label': 'Pin panel', onPressedChange: fn() },
  argTypes: {
    variant: { control: 'inline-radio', options: ['default', 'outline', 'segmented'] },
    size: { control: 'inline-radio', options: ['sm', 'default', 'lg'] },
  },
  render: (args) => (
    <Toggle {...args}>
      <Pin />
    </Toggle>
  ),
} satisfies Meta<typeof Toggle>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Outline: Story = { args: { variant: 'outline' } };

export const Pressed: Story = { args: { defaultPressed: true } };

export const Disabled: Story = { args: { disabled: true } };

export const WithLabel: Story = {
  args: { 'aria-label': undefined, variant: 'outline' },
  render: (args) => (
    <Toggle {...args}>
      <Bold data-icon="inline-start" />
      Bold
    </Toggle>
  ),
};

export const Sizes: Story = {
  render: (args) => (
    <div className="flex items-center gap-2">
      <Toggle {...args} size="sm" variant="outline">
        <Pin />
      </Toggle>
      <Toggle {...args} size="default" variant="outline">
        <Pin />
      </Toggle>
      <Toggle {...args} size="lg" variant="outline">
        <Pin />
      </Toggle>
    </div>
  ),
};

export const PressToToggle: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const toggle = canvas.getByRole('button', { name: 'Pin panel' });
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await userEvent.click(toggle);
    await expect(toggle).toHaveAttribute('aria-pressed', 'true');
    await expect(args.onPressedChange).toHaveBeenCalledWith(true, expect.anything());
  },
};
