import type { Meta, StoryObj } from '@storybook/react-vite';
import { AlertTriangle, Clock, Link2, ListTree } from 'lucide-react';
import { expect, fn } from 'storybook/test';
import { Badge } from './base-badge';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './base-tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from './base-tooltip';

const ICON_TABS = [
  { id: 'outline', label: 'Outline', icon: ListTree },
  { id: 'links', label: 'Links', icon: Link2 },
  { id: 'timeline', label: 'Timeline', icon: Clock },
  { id: 'problems', label: 'Problems', icon: AlertTriangle },
] as const;

const meta = {
  title: 'Base UI/Tabs',
  component: Tabs,
  args: { onValueChange: fn() },
} satisfies Meta<typeof Tabs>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Underline: Story = {
  args: { defaultValue: 'general' },
  render: (args) => (
    <Tabs {...args} className="w-80 gap-3">
      <TabsList className="border-b">
        <TabsTrigger value="general">General</TabsTrigger>
        <TabsTrigger value="appearance">Appearance</TabsTrigger>
        <TabsTrigger value="agents">Agents</TabsTrigger>
      </TabsList>
      <TabsContent value="general" className="text-sm text-muted-foreground">
        Project name, location and sync.
      </TabsContent>
      <TabsContent value="appearance" className="text-sm text-muted-foreground">
        Theme, fonts and density.
      </TabsContent>
      <TabsContent value="agents" className="text-sm text-muted-foreground">
        Which agents can edit this project.
      </TabsContent>
    </Tabs>
  ),
};

export const Line: Story = {
  args: { defaultValue: 'explore' },
  render: (args) => (
    <Tabs {...args} className="w-80 gap-3">
      <TabsList variant="line" activateOnFocus className="w-full justify-start gap-4 border-b p-0">
        <TabsTrigger variant="line" value="explore">
          Explore
        </TabsTrigger>
        <TabsTrigger variant="line" value="upload">
          Upload
        </TabsTrigger>
      </TabsList>
      <TabsContent value="explore" className="text-sm text-muted-foreground">
        Browse skills to add to this brain.
      </TabsContent>
      <TabsContent value="upload" className="text-sm text-muted-foreground">
        Upload a skill from your computer.
      </TabsContent>
    </Tabs>
  ),
};

export const IconTabs: Story = {
  args: { defaultValue: 'timeline' },
  render: (args) => (
    <Tabs {...args} className="w-80 items-center gap-12">
      <TabsList aria-label="Document panels" className="gap-3 border-b">
        {ICON_TABS.map(({ id, label, icon: Icon }) => (
          <Tooltip key={id}>
            <TooltipTrigger
              render={
                <TabsTrigger
                  value={id}
                  aria-label={id === 'problems' ? `${label} (3)` : label}
                  className="relative px-1"
                />
              }
            >
              <Icon className="size-4" />
              {id === 'problems' && (
                <Badge
                  variant="notification"
                  aria-hidden="true"
                  className="absolute -top-0.5 -end-2 h-3.5 rounded-full px-1 font-sans text-2xs"
                >
                  3
                </Badge>
              )}
            </TooltipTrigger>
            <TooltipContent side="bottom">{label}</TooltipContent>
          </Tooltip>
        ))}
      </TabsList>
      {ICON_TABS.map(({ id, label }) => (
        <TabsContent key={id} value={id} className="text-sm text-muted-foreground">
          {label} panel
        </TabsContent>
      ))}
    </Tabs>
  ),
  play: async ({ args, canvas, userEvent }) => {
    const links = canvas.getByRole('tab', { name: 'Links' });
    await userEvent.click(links);
    await expect(links).toHaveAttribute('aria-selected', 'true');
    await expect(await canvas.findByRole('tabpanel', { name: 'Links' })).toHaveTextContent(
      'Links panel',
    );
    await expect(args.onValueChange).toHaveBeenCalledWith('links', expect.anything());
  },
};
