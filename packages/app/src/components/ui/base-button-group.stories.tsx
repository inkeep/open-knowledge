import type { Meta, StoryObj } from '@storybook/react-vite';
import { ArrowLeft, ArrowRight, ChevronDown, Link2 } from 'lucide-react';
import { Button } from './base-button';
import { ButtonGroup, ButtonGroupSeparator, ButtonGroupText } from './base-button-group';

const meta = {
  title: 'Base UI/Button Group',
  component: ButtonGroup,
  args: { 'aria-label': 'Navigation history' },
} satisfies Meta<typeof ButtonGroup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const IconButtons: Story = {
  render: (args) => (
    <ButtonGroup {...args}>
      <Button variant="ghost" size="icon-sm" aria-label="Back">
        <ArrowLeft aria-hidden="true" />
      </Button>
      <Button variant="ghost" size="icon-sm" aria-label="Forward" disabled>
        <ArrowRight aria-hidden="true" />
      </Button>
    </ButtonGroup>
  ),
};

export const SplitButton: Story = {
  args: { 'aria-label': 'Send' },
  render: (args) => (
    <ButtonGroup {...args}>
      <Button variant="outline">Ask Claude</Button>
      <Button variant="outline" size="icon" aria-label="Choose agent">
        <ChevronDown aria-hidden="true" className="size-3.5 text-muted-foreground" />
      </Button>
    </ButtonGroup>
  ),
};

export const Vertical: Story = {
  args: { orientation: 'vertical', 'aria-label': 'Zoom' },
  render: (args) => (
    <ButtonGroup {...args}>
      <Button variant="outline">Zoom in</Button>
      <Button variant="outline">Zoom out</Button>
    </ButtonGroup>
  ),
};

export const WithTextAndSeparator: Story = {
  args: { 'aria-label': 'Share link' },
  render: (args) => (
    <ButtonGroup {...args}>
      <ButtonGroupText>
        <Link2 aria-hidden="true" />
        Link
      </ButtonGroupText>
      <Button variant="outline">Copy</Button>
      <ButtonGroupSeparator />
      <Button variant="outline">Open</Button>
    </ButtonGroup>
  ),
};

export const TextRenderedAsSpan: Story = {
  args: { 'aria-label': 'Word count' },
  render: (args) => (
    <ButtonGroup {...args}>
      <ButtonGroupText render={<span />}>1,204 words</ButtonGroupText>
      <Button variant="outline">Details</Button>
    </ButtonGroup>
  ),
};
