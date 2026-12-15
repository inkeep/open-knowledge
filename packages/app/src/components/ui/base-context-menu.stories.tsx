import type { Meta, StoryObj } from '@storybook/react-vite';
import { Copy, ExternalLink, FolderOpen, Settings, Share2, Trash2 } from 'lucide-react';
import { expect, fn, within } from 'storybook/test';
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuGroup,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from './base-context-menu';

const meta = {
  title: 'Base UI/Context Menu',
  component: ContextMenu,
  args: { onOpenChange: fn() },
  render: (args) => (
    <ContextMenu {...args}>
      <ContextMenuTrigger className="flex h-36 w-64 items-center justify-center rounded-lg border border-border border-dashed text-muted-foreground text-sm">
        Right-click here
      </ContextMenuTrigger>
      <ContextMenuContent className="w-56">
        <ContextMenuGroup>
          <ContextMenuLabel>Team Wiki</ContextMenuLabel>
          <ContextMenuItem>
            <ExternalLink className="rtl:-scale-x-100" />
            Open in New Window
          </ContextMenuItem>
          <ContextMenuItem>
            <Settings />
            Settings
            <ContextMenuShortcut>⌘,</ContextMenuShortcut>
          </ContextMenuItem>
          <ContextMenuSub>
            <ContextMenuSubTrigger>
              <Share2 />
              Share
            </ContextMenuSubTrigger>
            <ContextMenuSubContent>
              <ContextMenuItem>Copy link</ContextMenuItem>
              <ContextMenuItem>Export as Markdown</ContextMenuItem>
            </ContextMenuSubContent>
          </ContextMenuSub>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuGroup>
          <ContextMenuItem>
            <FolderOpen />
            Reveal in Finder
          </ContextMenuItem>
          <ContextMenuItem>
            <Copy />
            Copy path
          </ContextMenuItem>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuGroup>
          <ContextMenuLabel>View</ContextMenuLabel>
          <ContextMenuCheckboxItem defaultChecked>Show backlinks</ContextMenuCheckboxItem>
          <ContextMenuRadioGroup defaultValue="rich">
            <ContextMenuRadioItem value="rich">Rich text</ContextMenuRadioItem>
            <ContextMenuRadioItem value="source">Markdown source</ContextMenuRadioItem>
          </ContextMenuRadioGroup>
        </ContextMenuGroup>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive">
          <Trash2 />
          Delete
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  ),
} satisfies Meta<typeof ContextMenu>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Default: Story = {};

export const OpenFromRightClick: Story = {
  play: async ({ canvas, canvasElement, userEvent }) => {
    await userEvent.pointer({
      keys: '[MouseRight]',
      target: canvas.getByText('Right-click here'),
    });
    const menu = await within(canvasElement.ownerDocument.body).findByRole('menu');
    await expect(menu).toHaveAttribute('data-open');
    await expect(within(menu).getByRole('menuitem', { name: /Copy path/ })).toBeInTheDocument();
  },
};
