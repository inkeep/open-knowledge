import type { Meta, StoryObj } from '@storybook/react-vite';
import { Info } from 'lucide-react';
import { fn } from 'storybook/test';
import { Button } from './base-button';
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from './base-popover';

const meta = {
  title: 'Base UI/Popover',
  component: Popover,
  args: { onOpenChange: fn() },
  render: (args) => (
    <Popover {...args}>
      <PopoverTrigger render={<Button variant="outline" size="sm" />}>
        <Info data-icon="inline-start" />
        Sync status
      </PopoverTrigger>
      <PopoverContent>
        <PopoverHeader>
          <PopoverTitle>Up to date</PopoverTitle>
          <PopoverDescription>Last synced a minute ago. 3 pages changed today.</PopoverDescription>
        </PopoverHeader>
      </PopoverContent>
    </Popover>
  ),
} satisfies Meta<typeof Popover>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = { args: { defaultOpen: true } };
