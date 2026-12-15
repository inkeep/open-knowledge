import type { Meta, StoryObj } from '@storybook/react-vite';
import { History, Link2, ListTree } from 'lucide-react';
import { Button } from './base-button';
import { Separator } from './base-separator';

const meta = {
  title: 'Base UI/Separator',
  component: Separator,
} satisfies Meta<typeof Separator>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Horizontal: Story = {
  render: (args) => (
    <div className="flex w-72 flex-col gap-3 text-sm">
      <div>
        <p className="font-medium">Outgoing links</p>
        <p className="text-muted-foreground">Pages this doc links to</p>
      </div>
      <Separator {...args} />
      <div>
        <p className="font-medium">Backlinks</p>
        <p className="text-muted-foreground">Pages that link here</p>
      </div>
    </div>
  ),
};

export const Vertical: Story = {
  args: { orientation: 'vertical' },
  render: (args) => (
    <div className="flex h-8 items-center gap-1">
      <Button variant="ghost" size="icon-sm" aria-label="Outline">
        <ListTree />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Links">
        <Link2 />
      </Button>
      <Separator {...args} className="mx-1" />
      <Button variant="ghost" size="icon-sm" aria-label="Timeline">
        <History />
      </Button>
    </div>
  ),
};
