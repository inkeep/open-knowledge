'use client';

import { Tabs as TabsPrimitive } from '@base-ui/react/tabs';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

type TabsStyleProps<Props> = Omit<Props, 'className'> & { className?: string };

function Tabs({ className, ...props }: TabsStyleProps<TabsPrimitive.Root.Props>) {
  return (
    <TabsPrimitive.Root
      data-slot="tabs"
      className={cn('group/tabs flex flex-col', className)}
      {...props}
    />
  );
}

const tabsListVariants = cva(undefined, {
  variants: {
    variant: {
      underline: 'flex w-fit items-center gap-4 text-muted-foreground',
      line: 'inline-flex w-fit items-center justify-center gap-1 rounded-none bg-transparent p-[3px] text-muted-foreground group-data-horizontal/tabs:h-8 group-data-vertical/tabs:h-fit group-data-vertical/tabs:flex-col',
    },
  },
  defaultVariants: {
    variant: 'underline',
  },
});

function TabsList({
  className,
  variant = 'underline',
  ...props
}: TabsStyleProps<TabsPrimitive.List.Props> & VariantProps<typeof tabsListVariants>) {
  return (
    <TabsPrimitive.List
      data-slot="tabs-list"
      data-variant={variant}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  );
}

const TABS_TRIGGER_SHAPE =
  "relative inline-flex h-[calc(100%-1px)] flex-1 items-center justify-center gap-1.5 rounded-md border border-transparent px-1.5 py-0.5 text-sm font-medium whitespace-nowrap text-foreground/60 transition-all group-data-vertical/tabs:w-full group-data-vertical/tabs:justify-start hover:text-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 has-data-[icon=inline-end]:pr-1 has-data-[icon=inline-start]:pl-1 dark:text-muted-foreground dark:hover:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const tabsTriggerVariants = cva(undefined, {
  variants: {
    variant: {
      underline:
        '-mb-px inline-flex items-center justify-center gap-1.5 border-b-2 border-transparent py-2.5 text-sm font-medium whitespace-nowrap transition-colors hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 focus-visible:outline-1 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 data-active:border-foreground data-active:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0',
      line: [
        TABS_TRIGGER_SHAPE,
        '-mb-px h-full flex-none rounded-none border-0 border-b-2 border-transparent data-active:border-b-primary data-active:text-primary data-active:hover:text-primary dark:data-active:text-primary dark:data-active:hover:text-primary',
      ],
      plain: TABS_TRIGGER_SHAPE,
    },
  },
  defaultVariants: {
    variant: 'underline',
  },
});

function TabsTrigger({
  className,
  variant,
  ...props
}: TabsStyleProps<TabsPrimitive.Tab.Props> & VariantProps<typeof tabsTriggerVariants>) {
  return (
    <TabsPrimitive.Tab
      data-slot="tabs-trigger"
      className={cn(tabsTriggerVariants({ variant }), className)}
      {...props}
    />
  );
}

function TabsContent({ className, ...props }: TabsStyleProps<TabsPrimitive.Panel.Props>) {
  return (
    <TabsPrimitive.Panel
      data-slot="tabs-content"
      className={cn('outline-none focus-visible:outline-hidden', className)}
      {...props}
    />
  );
}

export { Tabs, TabsContent, TabsList, TabsTrigger };
