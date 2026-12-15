import { mergeProps } from '@base-ui/react/merge-props';
import { useRender } from '@base-ui/react/use-render';
import { cn } from '@/lib/utils';

function Label({ className, render, ...props }: useRender.ComponentProps<'label'>) {
  return useRender({
    defaultTagName: 'label',
    render,
    state: { slot: 'label' },
    props: mergeProps<'label'>(
      {
        className: cn(
          'flex items-center gap-2 text-sm leading-none font-medium select-none group-data-[disabled=true]:pointer-events-none group-data-[disabled=true]:opacity-50 peer-disabled:cursor-not-allowed peer-disabled:opacity-50 peer-data-disabled:cursor-not-allowed peer-data-disabled:opacity-50',
          className,
        ),
        onMouseDown(event) {
          if (
            event.target instanceof Element &&
            event.target.closest('button, input, select, textarea')
          ) {
            return;
          }
          if (!event.defaultPrevented && event.detail > 1) event.preventDefault();
        },
      },
      props,
    ),
  });
}

export { Label };
