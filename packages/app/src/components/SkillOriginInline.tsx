import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import { Trans } from '@lingui/react/macro';
import { ArrowUpRight } from 'lucide-react';
import { useId } from 'react';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { useSkillOrigin } from '@/hooks/use-skill-origin';

export function SkillOriginInline({
  scope,
  name,
  path,
}: {
  scope: SkillScope;
  name: string;
  path?: string;
}) {
  const importedTitleId = useId();
  const modifiedId = useId();
  const { origin, github, displaySource, importedTitle, modified } = useSkillOrigin({
    scope,
    name,
    path,
  });
  const sourceDescribedBy =
    [importedTitle ? importedTitleId : null, modified ? modifiedId : null]
      .filter(Boolean)
      .join(' ') || undefined;
  if (!origin) return null;
  return (
    <div className="flex w-max min-w-0 max-w-full items-center gap-1">
      {importedTitle ? (
        <span hidden id={importedTitleId}>
          {importedTitle}
        </span>
      ) : null}
      {github ? (
        <a
          href={github}
          target="_blank"
          rel="noreferrer"
          title={importedTitle ?? undefined}
          aria-describedby={sourceDescribedBy}
          className="flex h-6 min-w-6 max-w-48 grow basis-0 items-center gap-1 rounded-sm underline hover:text-foreground focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
        >
          <span className="truncate" dir="auto">
            {displaySource}
          </span>
          <ArrowUpRight className="size-3 shrink-0" aria-hidden="true" />
        </a>
      ) : (
        <Button
          variant="ghost"
          size="xs"
          disabled
          focusableWhenDisabled
          aria-describedby={sourceDescribedBy}
          title={importedTitle ?? undefined}
          className="h-6 min-w-0 max-w-48 grow basis-0 justify-start px-0 text-[length:inherit] text-muted-foreground data-disabled:pointer-events-auto data-disabled:opacity-100"
        >
          <span dir="auto" className="truncate">
            {displaySource}
          </span>
        </Button>
      )}
      {modified ? (
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                id={modifiedId}
                className="truncate rounded-sm bg-warning/10 px-0.5 py-0.5 font-medium text-warning"
              />
            }
          >
            <Trans>Modified</Trans>
          </TooltipTrigger>
          <TooltipContent side="top">
            <Trans>Edited locally since it was installed</Trans>
          </TooltipContent>
        </Tooltip>
      ) : null}
    </div>
  );
}
