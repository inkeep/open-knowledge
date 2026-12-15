import { Trans, useLingui } from '@lingui/react/macro';
import type { VariantProps } from 'class-variance-authority';
import { ArrowUpRightIcon } from 'lucide-react';
import { type MouseEvent, type ReactNode, type Ref, useId } from 'react';
import { buttonVariants } from '@/components/ui/base-button';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';

export function SettingsBrowserLink({
  href,
  variant,
  className,
  ref,
  children,
  'aria-label': ariaLabel,
}: {
  readonly href: string;
  readonly variant: VariantProps<typeof buttonVariants>['variant'];
  readonly className?: string;
  readonly ref?: Ref<HTMLAnchorElement>;
  readonly children: ReactNode;
  readonly 'aria-label'?: string;
}) {
  const { t } = useLingui();
  const descriptionId = useId();
  const openInBrowser = (event: MouseEvent<HTMLAnchorElement>) => {
    void dispatchExternalLinkClick(event, href)?.then((opened) => {
      if (!opened) toast.show({ title: t`Couldn't open the link.`, tone: 'error' });
    });
  };
  return (
    <>
      <a
        ref={ref}
        className={cn(buttonVariants({ size: 'sm', variant }), className)}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        aria-label={ariaLabel}
        aria-describedby={descriptionId}
        onClick={openInBrowser}
      >
        {children}
        <ArrowUpRightIcon aria-hidden="true" />
      </a>
      <span id={descriptionId} className="sr-only">
        <Trans>Opens in your browser</Trans>
      </span>
    </>
  );
}
