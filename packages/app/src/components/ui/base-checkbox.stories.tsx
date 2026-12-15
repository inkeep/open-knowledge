import type { Meta, StoryObj } from '@storybook/react-vite';
import { expect, fn } from 'storybook/test';
import { Checkbox } from './base-checkbox';
import { Field, FieldLabel } from './base-field';

const meta = {
  title: 'Base UI/Checkbox',
  component: Checkbox,
  args: { onCheckedChange: fn() },
  render: (args) => (
    <Field className="w-auto" disabled={args.disabled}>
      <div className="flex items-center gap-2">
        <Checkbox {...args} />
        <FieldLabel>Show hidden files</FieldLabel>
      </div>
    </Field>
  ),
} satisfies Meta<typeof Checkbox>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Unchecked: Story = {};

export const Checked: Story = { args: { defaultChecked: true } };

export const Disabled: Story = { args: { disabled: true } };

export const Indeterminate: Story = { args: { indeterminate: true } };

export const ClickToCheck: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const checkbox = canvas.getByRole('checkbox', { name: 'Show hidden files' });
    await userEvent.click(checkbox);
    await expect(checkbox).toBeChecked();
    await expect(args.onCheckedChange).toHaveBeenCalledWith(true, expect.anything());
  },
};
