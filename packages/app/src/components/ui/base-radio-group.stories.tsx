import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import { Field, FieldItem } from './base-field';
import { Label } from './base-label';
import {
  CardRadioGroup,
  CardRadioItem,
  RadioGroup,
  RadioGroupItem,
  SegmentedRadioGroup,
  SegmentedRadioItem,
} from './base-radio-group';

const meta = {
  title: 'Base UI/Radio Group',
  component: SegmentedRadioGroup,
  args: { onValueChange: fn() },
} satisfies Meta<typeof SegmentedRadioGroup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Segmented: Story = {
  args: { 'aria-label': 'Appearance', defaultValue: 'system' },
  render: (args) => (
    <SegmentedRadioGroup {...args}>
      <SegmentedRadioItem value="light">Light</SegmentedRadioItem>
      <SegmentedRadioItem value="dark">Dark</SegmentedRadioItem>
      <SegmentedRadioItem value="system">System</SegmentedRadioItem>
    </SegmentedRadioGroup>
  ),
};

export const Plain: Story = {
  args: { 'aria-label': 'Import source', defaultValue: 'zip' },
  render: (args) => (
    <RadioGroup {...args} className="w-72">
      {[
        { value: 'remote', label: 'From a link' },
        { value: 'zip', label: 'From a zip file' },
        { value: 'folder', label: 'From a folder' },
      ].map((option) => (
        <div key={option.value} className="flex items-center gap-2">
          <RadioGroupItem id={`plain-${option.value}`} value={option.value} />
          <Label htmlFor={`plain-${option.value}`}>{option.label}</Label>
        </div>
      ))}
    </RadioGroup>
  ),
};

export const Cards: Story = {
  args: { 'aria-label': 'Editor width', defaultValue: 'comfortable' },
  render: (args) => (
    <Field className="w-96">
      <CardRadioGroup {...args}>
        {[
          { value: 'narrow', label: 'Narrow', detail: 'Best for long reads' },
          { value: 'comfortable', label: 'Comfortable', detail: 'The default' },
          { value: 'full', label: 'Full width', detail: 'Tables and diagrams' },
        ].map((option) => (
          <FieldItem key={option.value}>
            <CardRadioItem value={option.value}>
              <span className="text-sm font-medium">{option.label}</span>
              <span className="text-xs text-muted-foreground">{option.detail}</span>
            </CardRadioItem>
          </FieldItem>
        ))}
      </CardRadioGroup>
    </Field>
  ),
};
