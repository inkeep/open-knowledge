import type { Meta, StoryObj } from '@storybook/react-vite';
import { Progress, ProgressLabel, ProgressValue } from './base-progress';

const meta = {
  title: 'Base UI/Progress',
  component: Progress,
  args: { value: 40 },
  argTypes: { value: { control: { type: 'range', min: 0, max: 100 } } },
  render: (args) => (
    <Progress {...args} className="w-72">
      <ProgressLabel>Import progress</ProgressLabel>
      <ProgressValue />
    </Progress>
  ),
} satisfies Meta<typeof Progress>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Indeterminate: Story = { args: { value: null } };

export const IndeterminateFill: Story = { args: { value: null, indeterminateFillPercent: 30 } };
