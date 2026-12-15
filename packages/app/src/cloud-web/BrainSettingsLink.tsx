import { useLingui } from '@lingui/react/macro';
import { useRouter } from '@tanstack/react-router';
import { SettingsIcon } from 'lucide-react';
import type { ComponentProps } from 'react';
import { buttonVariants } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { cn } from '@/lib/utils';
import { openBrainSettingsSection, useBrainSettingsSectionHref } from './brain-settings-navigation';
import { isPlainActivation } from './brain-switch';

export function BrainSettingsLink({
  section,
  onClick,
  ...props
}: Omit<ComponentProps<'a'>, 'href'> & { readonly section: string }) {
  const router = useRouter();
  const sectionHref = useBrainSettingsSectionHref();
  return (
    <a // oxlint-disable-line jsx-a11y/anchor-has-content -- Callers pass the link's content as children or through Base UI's render prop.
      {...props}
      href={sectionHref(section)}
      onClick={(event) => {
        if (!isPlainActivation(event)) return;
        onClick?.(event);
        if (event.defaultPrevented) return;
        event.preventDefault();
        void openBrainSettingsSection(router, section);
      }}
    />
  );
}

function ToolbarIconLink(props: ComponentProps<typeof BrainSettingsLink>) {
  return (
    <BrainSettingsLink
      {...props}
      className={cn(buttonVariants({ variant: 'ghost', size: 'icon-sm' }))}
    />
  );
}

export function BrainSettingsIconLink({ section }: { readonly section: string }) {
  const { t } = useLingui();
  const label = t`Brain settings`;
  return (
    <Tooltip>
      <TooltipTrigger render={<ToolbarIconLink section={section} aria-label={label} />}>
        <SettingsIcon aria-hidden="true" />
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}
