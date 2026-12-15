import type { Meta, StoryObj } from '@storybook/react-vite';
import { fn } from 'storybook/test';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from './base-select';

const MODELS = [
  { value: 'fast', label: 'Fast' },
  { value: 'balanced', label: 'Balanced' },
  { value: 'thorough', label: 'Thorough' },
];

const meta = {
  title: 'Base UI/Select',
  component: Select,
  args: { items: MODELS, defaultValue: 'balanced', onValueChange: fn() },
  render: (args) => (
    <div className="w-56">
      <Select {...args}>
        <SelectTrigger aria-label="Agent effort">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {(Array.isArray(args.items) ? args.items : MODELS).map((model) => (
            <SelectItem key={model.value} value={model.value}>
              {model.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  ),
} satisfies Meta<typeof Select>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = { args: { defaultOpen: true }, tags: ['!autodocs'] };

export const Disabled: Story = { args: { disabled: true } };

export const WithSeparator: Story = {
  args: { defaultOpen: true },
  tags: ['!autodocs'],
  render: (args) => (
    <div className="w-56">
      <Select {...args}>
        <SelectTrigger aria-label="Agent effort">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {MODELS.map((model) => (
            <SelectItem key={model.value} value={model.value}>
              {model.label}
            </SelectItem>
          ))}
          <SelectSeparator />
          <SelectItem value="off">Off</SelectItem>
        </SelectContent>
      </Select>
    </div>
  ),
};

export const Grouped: Story = {
  args: { defaultOpen: true },
  tags: ['!autodocs'],
  render: (args) => (
    <div className="w-56">
      <Select {...args}>
        <SelectTrigger aria-label="Agent effort">
          <SelectValue />
        </SelectTrigger>
        <SelectContent align="start">
          <SelectGroup>
            <SelectLabel>Effort</SelectLabel>
            {MODELS.map((model) => (
              <SelectItem key={model.value} value={model.value}>
                {model.label}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  ),
};

export const SmallWithPlaceholder: Story = {
  args: { defaultValue: null },
  render: (args) => (
    <div className="w-56">
      <Select {...args}>
        <SelectTrigger aria-label="Agent effort" size="sm">
          <SelectValue placeholder="Choose an effort" />
        </SelectTrigger>
        <SelectContent align="start">
          {MODELS.map((model) => (
            <SelectItem key={model.value} value={model.value}>
              {model.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  ),
};
