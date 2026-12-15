import type { Meta, StoryObj } from '@storybook/react-vite';
import { Field, FieldControl, FieldDescription, FieldError, FieldLabel } from './base-field';

const meta = {
  title: 'Base UI/Field',
  component: Field,
  render: (args) => (
    <Field {...args} className="w-72">
      <FieldLabel>Project name</FieldLabel>
      <FieldControl defaultValue="Field notes" required />
      <FieldDescription>Shown in the sidebar and in shared links.</FieldDescription>
      <FieldError match="valueMissing">Enter a project name.</FieldError>
    </Field>
  ),
} satisfies Meta<typeof Field>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Invalid: Story = {
  args: { invalid: true },
  render: (args) => (
    <Field {...args} className="w-72">
      <FieldLabel>Folder</FieldLabel>
      <FieldControl defaultValue="notes/../private" />
      <FieldError match>Choose a folder inside this project.</FieldError>
    </Field>
  ),
};

export const Disabled: Story = { args: { disabled: true } };
