import type { Meta, StoryObj } from '@storybook/react-vite';
import { ChevronRight } from 'lucide-react';
import { expect, fn } from 'storybook/test';
import { Badge } from './base-badge';
import {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
  CollapsibleContent,
  CollapsibleTrigger,
} from './base-collapsible';

const PROBLEMS = [
  'Line 4: Link target “roadmap/q3” does not exist',
  'Line 18: Heading levels skip from h2 to h4',
  'Line 31: Image is missing alt text',
] as const;

const meta = {
  title: 'Base UI/Collapsible',
  component: Collapsible,
  args: { onOpenChange: fn() },
  parameters: { layout: 'padded' },
  render: (args) => (
    <div className="w-80">
      <Collapsible {...args}>
        <CollapsibleTrigger className="group flex w-full cursor-pointer items-center gap-1.5 rounded px-2 py-1.5 text-start transition-colors hover:bg-muted">
          <ChevronRight
            aria-hidden="true"
            className="size-3.5 shrink-0 text-muted-foreground transition-transform group-data-[panel-open]:rotate-90 motion-reduce:transition-none"
          />
          <span className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">
            notes/planning.md
          </span>
          <Badge variant="gray" className="shrink-0">
            {PROBLEMS.length}
          </Badge>
        </CollapsibleTrigger>
        <CollapsibleContent className={COLLAPSIBLE_CONTENT_MOTION}>
          <ul className="flex flex-col gap-0.5 pb-1 ps-7">
            {PROBLEMS.map((problem) => (
              <li key={problem} className="py-1 text-xs text-muted-foreground">
                {problem}
              </li>
            ))}
          </ul>
        </CollapsibleContent>
      </Collapsible>
    </div>
  ),
} satisfies Meta<typeof Collapsible>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Closed: Story = {};

export const Open: Story = { args: { defaultOpen: true } };

export const ClickToExpand: Story = {
  play: async ({ args, canvas, userEvent }) => {
    const trigger = canvas.getByRole('button', { name: /notes\/planning\.md/ });
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await userEvent.click(trigger);
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const problem = await canvas.findByText(PROBLEMS[0]);
    await expect(problem.closest('[data-slot=collapsible-content]')).toHaveAttribute('data-open');
    await expect(args.onOpenChange).toHaveBeenCalledWith(true, expect.anything());
  },
};

export const Card: Story = {
  args: { defaultOpen: true },
  render: (args) => (
    <div className="w-96">
      <CollapsibleCard {...args}>
        <CollapsibleCardTrigger>
          <ChevronRight
            aria-hidden="true"
            className="size-4 shrink-0 text-muted-foreground transition-transform group-data-panel-open:rotate-90 motion-reduce:transition-none"
          />
          <span className="min-w-0 flex-1 font-medium">notes/planning.md</span>
          <span className="shrink-0 text-muted-foreground">{PROBLEMS.length}</span>
        </CollapsibleCardTrigger>
        <CollapsibleCardContent>
          <ul className="divide-y">
            {PROBLEMS.map((problem) => (
              <li key={problem} className="px-3 py-2.5 text-muted-foreground">
                {problem}
              </li>
            ))}
          </ul>
        </CollapsibleCardContent>
      </CollapsibleCard>
    </div>
  ),
};

export const CardClickToCollapse: Story = {
  ...Card,
  play: async ({ args, canvas, userEvent }) => {
    const trigger = canvas.getByRole('button', { name: /notes\/planning\.md/ });
    await expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await userEvent.click(trigger);
    await expect(trigger).toHaveAttribute('aria-expanded', 'false');
    await expect(args.onOpenChange).toHaveBeenCalledWith(false, expect.anything());
  },
};
