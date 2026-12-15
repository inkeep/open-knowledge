import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Field, FieldLabel } from './base-field';
import { Switch } from './base-switch';

const meta = {
  title: 'Base UI/Switch',
  component: Switch,
  args: { onCheckedChange: fn(), size: 'default' },
  argTypes: { size: { control: 'inline-radio', options: ['default', 'sm'] } },
  render: (args) => (
    <Field className="w-72" disabled={args.disabled}>
      <div className="flex items-center justify-between gap-4">
        <FieldLabel>Sync on save</FieldLabel>
        <Switch {...args} />
      </div>
    </Field>
  ),
} satisfies Meta<typeof Switch>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Off: Story = {};

export const On: Story = { args: { defaultChecked: true } };

export const Disabled: Story = { args: { disabled: true, defaultChecked: true } };

export const Small: Story = { args: { size: 'sm', defaultChecked: true } };
