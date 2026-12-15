import type { Meta, StoryObj } from '@storybook/react-vite';
import type { VariantProps } from 'class-variance-authority';
import { Plus, Settings } from 'lucide-react';
import { fn } from 'storybook/test';
import { Button, type buttonVariants } from './base-button';

type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>['variant']>;
type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>['size']>;

const VARIANTS: readonly ButtonVariant[] = [
  'default',
  'secondary',
  'outline',
  'outline-mono',
  'ghost',
  'ghost-mono',
  'warning',
  'destructive',
  'link',
  'link-muted',
];

const SIZES: readonly ButtonSize[] = ['xs', 'sm', 'default', 'lg'];

const ICON_SIZES: readonly ButtonSize[] = ['icon-xs', 'icon-sm', 'icon', 'icon-lg'];

const meta = {
  title: 'Base UI/Button',
  component: Button,
  args: { children: 'Save changes', onClick: fn() },
  argTypes: {
    variant: { control: 'select', options: VARIANTS },
    size: { control: 'select', options: [...SIZES, ...ICON_SIZES] },
  },
} satisfies Meta<typeof Button>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Playground: Story = {};

export const Variants: Story = {
  render: (args) => (
    <div className="flex max-w-xl flex-wrap gap-2">
      {VARIANTS.map((variant) => (
        <Button key={variant} {...args} variant={variant}>
          {variant}
        </Button>
      ))}
    </div>
  ),
};

export const Sizes: Story = {
  render: (args) => (
    <div className="flex items-center gap-2">
      {SIZES.map((size) => (
        <Button key={size} {...args} variant="outline" size={size}>
          {size}
        </Button>
      ))}
    </div>
  ),
};

export const IconButtons: Story = {
  render: (args) => (
    <div className="flex items-center gap-2">
      {ICON_SIZES.map((size) => (
        <Button key={size} {...args} variant="ghost" size={size} aria-label="Settings">
          <Settings />
        </Button>
      ))}
    </div>
  ),
};

export const WithIcon: Story = {
  args: { variant: 'outline' },
  render: (args) => (
    <Button {...args}>
      <Plus data-icon="inline-start" />
      New page
    </Button>
  ),
};

export const Disabled: Story = { args: { disabled: true } };
