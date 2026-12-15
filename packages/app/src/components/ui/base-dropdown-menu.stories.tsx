import type { Meta, StoryObj } from '@storybook/react-vite';
import { Copy, Ellipsis, FileText, History, Share2, Trash2 } from 'lucide-react';
import { expect, fn, within } from 'storybook/test';
import { Button } from './base-button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuLinkItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from './base-dropdown-menu';

const meta = {
  title: 'Base UI/Dropdown Menu',
  component: DropdownMenu,
  args: { onOpenChange: fn() },
  render: (args) => (
    <DropdownMenu {...args}>
      <DropdownMenuTrigger
        render={<Button variant="ghost" size="icon-sm" aria-label="Page actions" />}
      >
        <Ellipsis />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-56">
        <DropdownMenuGroup>
          <DropdownMenuLabel>planning.md</DropdownMenuLabel>
          <DropdownMenuItem>
            <FileText />
            Open
            <DropdownMenuShortcut>↵</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem>
            <Copy />
            Copy link
          </DropdownMenuItem>
          <DropdownMenuLinkItem href="#history" closeOnClick>
            <History />
            Open history
          </DropdownMenuLinkItem>
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Share2 />
              Share
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuItem>Copy public link</DropdownMenuItem>
              <DropdownMenuItem>Export as Markdown</DropdownMenuItem>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>View</DropdownMenuLabel>
          <DropdownMenuCheckboxItem defaultChecked>Show backlinks</DropdownMenuCheckboxItem>
          <DropdownMenuRadioGroup defaultValue="rich">
            <DropdownMenuRadioItem value="rich">Rich text</DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="source">Markdown source</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive">
          <Trash2 />
          Delete
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  ),
} satisfies Meta<typeof DropdownMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const Open: Story = { args: { defaultOpen: true }, tags: ['!autodocs'] };

export const OpenFromTrigger: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.click(canvas.getByRole('button', { name: 'Page actions' }));
    const menu = await within(canvasElement.ownerDocument.body).findByRole('menu');
    await expect(menu).toHaveAttribute('data-open');
    await expect(within(menu).getByRole('menuitem', { name: /Delete/ })).toBeInTheDocument();
  },
};
