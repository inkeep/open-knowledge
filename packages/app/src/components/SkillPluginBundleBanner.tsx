import { Trans, useLingui } from '@lingui/react/macro';
import { ArrowUpRightIcon, PackageIcon } from 'lucide-react';
import { useState } from 'react';
import {
  type SkillBundleDisclosure,
  SkillPluginBundleDialog,
} from '@/components/SkillPluginBundleDialog';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

export function SkillPluginBundleBanner({
  bundle,
  source,
  previewedName,
}: {
  bundle: SkillBundleDisclosure;
  source: string;
  previewedName: string;
}) {
  const { t } = useLingui();
  const [picking, setPicking] = useState(false);

  if (bundle.names.length <= 1) return null;

  const caps = [
    bundle.capabilities?.hooks ? t`hooks` : null,
    bundle.capabilities?.commands ? t`commands` : null,
    bundle.capabilities?.mcp ? t`MCP servers` : null,
    bundle.capabilities?.agents ? t`subagents` : null,
  ].filter((c): c is string => c !== null);
  const count = bundle.names.length;
  const plugin = bundle.plugin;
  const siblings = bundle.names.filter((n) => n !== previewedName);
  const shownSiblings = siblings.slice(0, 4);

  return (
    <div className="editor-content-aligned">
      <Alert role="note" className="my-3 bg-muted/40 px-4 py-3">
        <PackageIcon className="size-4" aria-hidden />
        <AlertTitle>
          {plugin ? (
            <Trans>
              {plugin} ships {siblings.length} other skills
            </Trans>
          ) : (
            <Trans>{siblings.length} other skills by this publisher</Trans>
          )}
        </AlertTitle>
        <AlertDescription className="min-w-0">
          {caps.length > 0 ? (
            <span>
              <Trans>
                The plugin also ships {caps.join(', ')} — named here, never installed by
                OpenKnowledge.
              </Trans>
            </span>
          ) : null}
        </AlertDescription>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 [:where([class~='group/alert']):has(>svg)_&]:col-start-2">
          {shownSiblings.map((n) => (
            <code
              key={n}
              className="rounded-sm bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground/80"
            >
              {n}
            </code>
          ))}
          <Button
            variant="link"
            size="sm"
            className="px-1"
            data-testid="plugin-bundle-pick"
            onClick={() => setPicking(true)}
          >
            <Trans>See all {count} skills</Trans>
          </Button>
          {bundle.repositoryUrl ? (
            <a
              href={bundle.repositoryUrl}
              target="_blank"
              rel="noreferrer"
              className={cn(buttonVariants({ variant: 'ghost', size: 'sm' }))}
            >
              <Trans>View plugin</Trans>
              <ArrowUpRightIcon className="size-3.5" />
            </a>
          ) : null}
        </div>
      </Alert>
      <SkillPluginBundleDialog
        bundle={picking ? bundle : null}
        source={source}
        onOpenChange={setPicking}
      />
    </div>
  );
}
