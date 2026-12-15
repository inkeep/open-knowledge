import { cva } from 'class-variance-authority';

export const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-sm font-medium whitespace-nowrap transition-all outline-none select-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 active:not-aria-[haspopup]:translate-y-px disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-3 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          'bg-primary text-primary-foreground hover:bg-primary/80 [a]:hover:bg-primary/80 font-mono uppercase',
        outline:
          'border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50',
        'outline-mono':
          'border-border bg-background hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground dark:border-input dark:bg-input/30 dark:hover:bg-input/50 font-mono uppercase',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost:
          'hover:bg-muted hover:text-foreground text-muted-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground aria-[haspopup]:aria-expanded:bg-muted aria-[haspopup]:aria-expanded:text-foreground dark:hover:bg-muted/50',
        warning:
          'bg-warning/10 text-warning hover:border-warning/40 hover:bg-transparent data-[state=open]:border-warning/40 data-[state=open]:bg-transparent aria-[haspopup]:aria-expanded:border-warning/40 aria-[haspopup]:aria-expanded:bg-transparent focus-visible:border-warning focus-visible:ring-warning/40',
        'ghost-mono':
          'hover:bg-muted hover:text-foreground text-muted-foreground data-[state=open]:bg-muted data-[state=open]:text-foreground aria-[haspopup]:aria-expanded:bg-muted aria-[haspopup]:aria-expanded:text-foreground dark:hover:bg-muted/50 font-mono uppercase',
        destructive:
          'bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/20 dark:text-[color-mix(in_oklab,var(--destructive),white_12%)] dark:hover:bg-destructive/30 dark:focus-visible:ring-destructive/40 font-mono uppercase',
        link: 'text-primary underline-offset-4 hover:underline',
        'link-muted': 'text-muted-foreground hover:text-foreground font-normal',
      },
      size: {
        default:
          'h-(--btn-h) [--btn-h:--spacing(8)] pointer-coarse:[--btn-h:--spacing(10)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        xs: "h-(--btn-h) [--btn-h:--spacing(6)] pointer-coarse:[--btn-h:--spacing(9)] gap-1 rounded-[min(var(--radius-md),10px)] px-2 text-xs in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-(--btn-h) [--btn-h:--spacing(7)] pointer-coarse:[--btn-h:--spacing(10)] gap-1 rounded-[min(var(--radius-md),12px)] px-2.5 text-[0.8rem] in-data-[slot=button-group]:rounded-lg has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3.5",
        lg: 'h-(--btn-h) [--btn-h:--spacing(9)] pointer-coarse:[--btn-h:--spacing(11)] gap-1.5 px-2.5 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        icon: 'size-(--btn-size) [--btn-size:--spacing(8)] pointer-coarse:[--btn-size:--spacing(10)]',
        'icon-xs':
          "size-(--btn-size) [--btn-size:--spacing(6)] pointer-coarse:[--btn-size:--spacing(9)] rounded-[min(var(--radius-md),10px)] in-data-[slot=button-group]:rounded-lg [&_svg:not([class*='size-'])]:size-3.5",
        'icon-sm':
          'size-(--btn-size) [--btn-size:--spacing(7)] pointer-coarse:[--btn-size:--spacing(10)] rounded-[min(var(--radius-md),12px)] in-data-[slot=button-group]:rounded-lg',
        'icon-lg':
          'size-(--btn-size) [--btn-size:--spacing(9)] pointer-coarse:[--btn-size:--spacing(11)]',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);
