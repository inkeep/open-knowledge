import type { Meta, StoryObj } from '@storybook/react-vite';
import { Meter, MeterIndicator, MeterLabel, MeterTrack } from './base-meter';

const meta = {
  title: 'Base UI/Meter',
  component: Meter,
  args: { value: 64 },
  argTypes: { value: { control: { type: 'range', min: 0, max: 100 } } },
  render: (args) => (
    <Meter {...args} className="w-72">
      <MeterLabel>Storage used</MeterLabel>
      <MeterTrack>
        <MeterIndicator />
      </MeterTrack>
    </Meter>
  ),
} satisfies Meta<typeof Meter>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const NearlyFull: Story = { args: { value: 96 } };
