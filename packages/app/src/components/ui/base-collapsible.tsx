'use client';

import { Collapsible as CollapsiblePrimitive } from '@base-ui/react/collapsible';
import { cn } from '@/lib/utils';

function Collapsible({ ...props }: CollapsiblePrimitive.Root.Props) {
  return <CollapsiblePrimitive.Root data-slot="collapsible" {...props} />;
}

function CollapsibleTrigger({ ...props }: CollapsiblePrimitive.Trigger.Props) {
  return <CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props} />;
}

function CollapsibleContent({ ...props }: CollapsiblePrimitive.Panel.Props) {
  return <CollapsiblePrimitive.Panel data-slot="collapsible-content" {...props} />;
}

const COLLAPSIBLE_CONTENT_MOTION =
  'h-[var(--collapsible-panel-height)] overflow-hidden transition-[height,opacity] duration-150 ease-out data-starting-style:h-0 data-starting-style:opacity-0 data-ending-style:h-0 data-ending-style:opacity-0 data-ending-style:ease-in motion-reduce:transition-opacity motion-reduce:data-starting-style:h-[var(--collapsible-panel-height)] motion-reduce:data-ending-style:h-[var(--collapsible-panel-height)]';

type CardProps<Props> = Omit<Props, 'className'>;

function CollapsibleCard(props: CardProps<CollapsiblePrimitive.Root.Props>) {
  return (
    <CollapsiblePrimitive.Root
      data-slot="collapsible-card"
      className="rounded-lg border text-sm"
      {...props}
    />
  );
}

function CollapsibleCardTrigger(props: CardProps<CollapsiblePrimitive.Trigger.Props>) {
  return (
    <CollapsiblePrimitive.Trigger
      data-slot="collapsible-card-trigger"
      className="group flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-start outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50 data-panel-open:rounded-b-none data-panel-open:bg-muted/50"
      {...props}
    />
  );
}

function CollapsibleCardContent(props: CardProps<CollapsiblePrimitive.Panel.Props>) {
  return (
    <CollapsiblePrimitive.Panel
      data-slot="collapsible-card-content"
      className={cn(COLLAPSIBLE_CONTENT_MOTION, 'border-t')}
      {...props}
    />
  );
}

export {
  COLLAPSIBLE_CONTENT_MOTION,
  Collapsible,
  CollapsibleCard,
  CollapsibleCardContent,
  CollapsibleCardTrigger,
  CollapsibleContent,
  CollapsibleTrigger,
};
