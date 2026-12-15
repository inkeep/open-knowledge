import type { Meta, StoryObj } from '@storybook/react-vite';
import { Bold, Italic, Underline } from 'lucide-react';
import { useState } from 'react';
import { expect, fn } from 'storybook/test';
import { type PanelScope, PanelScopeHeader } from '@/components/PanelScopeHeader';
import { ToggleGroup, ToggleGroupItem } from './base-toggle-group';

function ScopeSwitchDemo() {
  const [scope, setScope] = useState<PanelScope>('doc');
  return (
    <div className="w-80">
      <PanelScopeHeader scope={scope} onScopeChange={setScope} />
    </div>
  );
}

const meta = {
  title: 'Base UI/Toggle Group',
  component: ToggleGroup,
  args: { onValueChange: fn() },
} satisfies Meta<typeof ToggleGroup>;

export default meta;
type Story = StoryObj<typeof meta>;

export const ScopeSwitch: Story = {
  render: () => <ScopeSwitchDemo />,
  play: async ({ canvas, userEvent }) => {
    const doc = canvas.getByRole('button', { name: 'This doc' });
    const brain = canvas.getByRole('button', { name: 'This project' });
    await userEvent.click(brain);
    await expect(brain).toHaveAttribute('aria-pressed', 'true');
    await expect(doc).toHaveAttribute('aria-pressed', 'false');
  },
};

export const ModeSwitch: Story = {
  args: {
    'aria-label': 'Orphan mode',
    variant: 'outline',
    size: 'sm',
    defaultValue: ['incoming'],
  },
  render: (args) => (
    <ToggleGroup {...args}>
      <ToggleGroupItem value="incoming">No Incoming</ToggleGroupItem>
      <ToggleGroupItem value="outgoing">No Outgoing</ToggleGroupItem>
      <ToggleGroupItem value="both">Both</ToggleGroupItem>
    </ToggleGroup>
  ),
};

export const MultipleSelection: Story = {
  args: {
    'aria-label': 'Text formatting',
    variant: 'outline',
    multiple: true,
    defaultValue: ['bold'],
  },
  render: (args) => (
    <ToggleGroup {...args}>
      <ToggleGroupItem value="bold" aria-label="Bold">
        <Bold />
      </ToggleGroupItem>
      <ToggleGroupItem value="italic" aria-label="Italic">
        <Italic />
      </ToggleGroupItem>
      <ToggleGroupItem value="underline" aria-label="Underline">
        <Underline />
      </ToggleGroupItem>
    </ToggleGroup>
  ),
};

export const Vertical: Story = {
  args: {
    'aria-label': 'Density',
    variant: 'outline',
    orientation: 'vertical',
    defaultValue: ['comfortable'],
  },
  render: (args) => (
    <ToggleGroup {...args}>
      <ToggleGroupItem value="compact">Compact</ToggleGroupItem>
      <ToggleGroupItem value="comfortable">Comfortable</ToggleGroupItem>
      <ToggleGroupItem value="spacious">Spacious</ToggleGroupItem>
    </ToggleGroup>
  ),
};
