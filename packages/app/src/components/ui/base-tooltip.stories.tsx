import type { Meta, StoryObj } from '@storybook/react-vite';
import { Bold, Copy } from 'lucide-react';
import { expect, within } from 'storybook/test';
import { Button } from './base-button';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './base-tooltip';
import { Kbd } from './kbd';

const meta = {
  title: 'Base UI/Tooltip',
  component: Tooltip,
  render: (args) => (
    <Tooltip {...args}>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Copy link" />}>
        <Copy />
      </TooltipTrigger>
      <TooltipContent>Copy link</TooltipContent>
    </Tooltip>
  ),
} satisfies Meta<typeof Tooltip>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = { args: { defaultOpen: true } };

export const WithShortcut: Story = {
  args: { defaultOpen: true },
  render: (args) => (
    <Tooltip {...args}>
      <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Bold" />}>
        <Bold />
      </TooltipTrigger>
      <TooltipContent>
        Bold <Kbd>⌘</Kbd>
        <Kbd>B</Kbd>
      </TooltipContent>
    </Tooltip>
  ),
};

const SIDE_CELLS = [
  { side: 'top', cell: 'col-start-2 row-start-1' },
  { side: 'left', cell: 'col-start-1 row-start-2' },
  { side: 'right', cell: 'col-start-3 row-start-2' },
  { side: 'bottom', cell: 'col-start-2 row-start-3' },
] as const;

export const Sides: Story = {
  render: () => (
    <div className="grid grid-cols-3 grid-rows-3 place-items-center gap-x-28 gap-y-14 px-32 py-14">
      {SIDE_CELLS.map(({ side, cell }) => (
        <div key={side} className={cell}>
          <TooltipProvider>
            <Tooltip defaultOpen>
              <TooltipTrigger render={<Button variant="outline" size="sm" />}>
                {side}
              </TooltipTrigger>
              <TooltipContent side={side}>Opens on the {side}</TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      ))}
    </div>
  ),
};

export const OpensOnHover: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.hover(canvas.getByRole('button', { name: 'Copy link' }));
    const page = within(canvasElement.ownerDocument.body);
    await expect(await page.findByText('Copy link')).toHaveAttribute('data-open');
  },
};
