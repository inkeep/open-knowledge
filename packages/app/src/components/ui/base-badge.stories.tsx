import type { Meta, StoryObj } from '@storybook/react-vite';
import type { VariantProps } from 'class-variance-authority';
import { CircleAlert, GitBranch } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Badge, type badgeVariants } from './base-badge';
import { LIST_ITEM_CURRENT_CLASSES, LIST_ITEM_HIGHLIGHT_CLASSES } from './list-item-states';

type BadgeVariant = NonNullable<VariantProps<typeof badgeVariants>['variant']>;

const VARIANTS: readonly BadgeVariant[] = [
  'default',
  'secondary',
  'outline',
  'ghost',
  'link',
  'dashed',
  'primary',
  'workspace-personal',
  'workspace-team',
  'gray',
  'success',
  'warning',
  'notification',
  'destructive',
];

const WORKSPACE_PLANS = [
  { name: 'Personal workspace', plan: 'Creator', variant: 'workspace-personal' },
  { name: 'Personal workspace', plan: 'Max', variant: 'workspace-personal' },
  { name: 'Team workspace', plan: 'Teams Pro', variant: 'workspace-team' },
  { name: 'Guest workspace', plan: 'Guest', variant: 'gray' },
] satisfies readonly { name: string; plan: string; variant: BadgeVariant }[];

const meta = {
  title: 'Base UI/Badge',
  component: Badge,
  args: { children: 'Draft', variant: 'default' },
  argTypes: { variant: { control: 'select', options: VARIANTS } },
} satisfies Meta<typeof Badge>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Variants: Story = {
  render: (args) => (
    <div className="flex max-w-md flex-wrap gap-2">
      {VARIANTS.map((variant) => (
        <Badge key={variant} {...args} variant={variant}>
          {variant}
        </Badge>
      ))}
    </div>
  ),
};

export const WithIcon: Story = {
  render: (args) => (
    <div className="flex gap-2">
      <Badge {...args} variant="secondary">
        <GitBranch data-icon="inline-start" />
        main
      </Badge>
      <Badge {...args} variant="destructive">
        <CircleAlert data-icon="inline-start" />3 errors
      </Badge>
    </div>
  ),
};

export const ProblemsCount: Story = {
  args: { variant: 'gray', children: '12' },
};

export const WorkspacePlans: Story = {
  render: () => (
    <div className="grid gap-6 sm:grid-cols-3">
      {[
        { name: 'Default', current: false, highlighted: false },
        { name: 'Selected', current: true, highlighted: false },
        { name: 'Selected + hover', current: true, highlighted: true },
      ].map((state) => (
        <div key={state.name} className="flex flex-col gap-2">
          <span className="text-muted-foreground text-sm">{state.name}</span>
          {WORKSPACE_PLANS.map((workspace) => (
            <div
              key={workspace.plan}
              data-current={state.current ? 'true' : undefined}
              data-selected={state.highlighted}
              className={cn(
                'relative flex items-center gap-2 rounded-sm bg-popover px-2 py-1.5 text-sm text-popover-foreground',
                LIST_ITEM_CURRENT_CLASSES,
                LIST_ITEM_HIGHLIGHT_CLASSES,
              )}
            >
              <span>{workspace.name}</span>
              <Badge variant={workspace.variant} size="sm">
                {workspace.plan}
              </Badge>
            </div>
          ))}
        </div>
      ))}
    </div>
  ),
};

export const RenderedAsLink: Story = {
  render: (args) => (
    <Badge
      {...args}
      variant="outline"
      render={
        <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Base UI's render merges the badge's children into this anchor.
          href="#badge-link"
        />
      }
    >
      Open in Timeline
    </Badge>
  ),
};
