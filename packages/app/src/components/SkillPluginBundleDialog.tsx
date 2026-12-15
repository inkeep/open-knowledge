import type { SkillScope } from '@inkeep/openknowledge-core/schemas/api';
import type { PluginBundleMetadata } from '@inkeep/openknowledge-core/skills-catalog/schema';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { Fragment, useEffect, useState } from 'react';
import { EntityName } from '@/components/entity-name';
import { Button } from '@/components/ui/base-button';
import { Checkbox } from '@/components/ui/base-checkbox';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Label } from '@/components/ui/base-label';
import { Spinner } from '@/components/ui/spinner';
import { useSkills } from '@/hooks/use-skills';
import { useAddableSkillScopes } from '@/lib/device-skills';
import { takeBrainRequestScope } from '@/lib/public-api-client';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { discoverSkillsInSource, importSkillsBulk } from '@/lib/skills-api';
import { toast } from '@/lib/toast';

export interface SkillBundleDisclosure {
  plugin: string | null;
  names: readonly string[];
  descriptions?: Readonly<Record<string, string | null>>;
  capabilities?: PluginBundleMetadata['capabilities'];
  repositoryUrl?: string;
}

interface SkillPluginBundleDialogProps {
  bundle: SkillBundleDisclosure | null;
  source: string;
  onOpenChange: (open: boolean) => void;
}

export function SkillPluginBundleDialog(props: SkillPluginBundleDialogProps) {
  if (!props.bundle) return null;
  return <OpenSkillPluginBundleDialog {...props} bundle={props.bundle} />;
}

function OpenSkillPluginBundleDialog({
  bundle,
  source,
  onOpenChange,
}: SkillPluginBundleDialogProps & { bundle: SkillBundleDisclosure }) {
  const { t } = useLingui();
  const addScopes = useAddableSkillScopes();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const [adding, setAdding] = useState<SkillScope | null>(null);
  const [described, setDescribed] = useState<ReadonlyMap<string, string | null>>(
    () => new Map(Object.entries(bundle.descriptions ?? {})),
  );
  const skillsState = useSkills();
  const listed = skillsState.status === 'ready' ? skillsState.data : [];
  const addedEverywhere = (skillName: string): boolean =>
    addScopes.every((scope) => listed.some((s) => s.scope === scope && s.name === skillName));

  useEffect(() => {
    const ctrl = new AbortController();
    void discoverSkillsInSource(source, ctrl.signal).then((res) => {
      if (ctrl.signal.aborted || !res.ok) return;
      setDescribed(new Map(res.skills.map((s) => [s.name, s.description])));
    });
    return () => ctrl.abort();
  }, [source]);

  const { plugin, names } = bundle;
  const busy = adding !== null;
  const selectableNames = names.filter((n) => !addedEverywhere(n));
  const allSelected = selected.size === selectableNames.length && selectableNames.length > 0;

  function toggle(name: string, on: boolean) {
    const next = new Set(selected);
    if (on) next.add(name);
    else next.delete(name);
    setSelected(next);
  }

  async function add(scope: SkillScope) {
    setAdding(scope);
    const requestScope = takeBrainRequestScope();
    const result = await importSkillsBulk({ source, skills: [...selected], scope }, requestScope);
    if (requestScope.signal.aborted) return;
    setAdding(null);
    const from =
      plugin === null ? (
        <code className="font-mono" translate="no">
          {source}
        </code>
      ) : (
        <EntityName>{plugin}</EntityName>
      );
    if (!result.ok) {
      const detail = <>{result.error}</>;
      toast.show({
        title: (
          <Trans>
            Couldn't add skills from {from}: {detail}
          </Trans>
        ),
        tone: 'error',
      });
      return;
    }
    const { imported, failed } = result;
    if (failed > 0) {
      const failedNames = result.results
        .filter((r) => r.status === 'failed' || r.status === 'not-found')
        .map(({ requested }, index) => (
          <Fragment key={requested}>
            <span>{index === 0 ? '' : ', '}</span>
            <EntityName>{requested}</EntityName>
          </Fragment>
        ));
      const names = <>{failedNames}</>;
      toast.show({
        title: (
          <Trans>
            Added {imported}, but {failed} couldn't be added: {names}
          </Trans>
        ),
        tone: 'error',
      });
    } else if (imported === 0) {
      toast.show({ title: t`Nothing new to add. Those skills are already here.`, tone: 'info' });
    } else {
      toast.show({
        title: renderLocalizedMessage(
          msg({
            message:
              '{imported, plural, one {Added # skill from {from}} other {Added # skills from {from}}}',
          }),
          { imported, from },
        ),
        tone: 'success',
      });
    }
    onOpenChange(false);
  }

  const pluginName = plugin === null ? null : <EntityName>{plugin}</EntityName>;
  const sourcePath = (
    <code className="font-mono" translate="no">
      {source}
    </code>
  );
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) onOpenChange(false);
      }}
    >
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {plugin ? (
              <Trans>Add skills from {pluginName}</Trans>
            ) : (
              <Trans>Add skills from {sourcePath}</Trans>
            )}
          </DialogTitle>
          <DialogDescription>
            {plugin ? (
              <Trans>
                Pick the skills to add. Each one lands as an editable skill you own and keeps its
                frontmatter, such as allowed-tools and hooks, as its author wrote it. The plugin's
                own hooks, commands, and MCP servers are not added.
              </Trans>
            ) : (
              <Trans>Pick the skills to add. Each one lands as an editable skill you own.</Trans>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-4">
          <div className="flex items-center justify-between">
            <p className="font-medium text-xs font-mono text-foreground/70 uppercase tracking-wider">
              <Trans>
                {selected.size} of {selectableNames.length} selected
              </Trans>
            </p>
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setSelected(allSelected ? new Set() : new Set(selectableNames))}
            >
              {allSelected ? <Trans>Clear</Trans> : <Trans>Select all</Trans>}
            </Button>
          </div>
          <div className="max-h-72 overflow-y-auto rounded-md border border-border divide-y divide-border">
            {names.map((name) => {
              const description = described.get(name);
              const added = addedEverywhere(name);
              return (
                <Label
                  key={name}
                  className="flex cursor-pointer items-start gap-3 p-3 text-sm font-normal hover:bg-muted/40"
                >
                  <Checkbox
                    checked={added || selected.has(name)}
                    disabled={busy || added}
                    onCheckedChange={(checked) => toggle(name, checked === true)}
                    className="mt-0.5"
                  />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex items-center gap-2">
                      <span className="font-mono">{name}</span>
                      {added ? (
                        <span className="shrink-0 rounded-sm bg-muted px-1.5 py-0.5 text-[10px] text-muted-foreground uppercase tracking-wide">
                          <Trans>Added</Trans>
                        </span>
                      ) : null}
                    </span>
                    {description ? (
                      <span className="text-1sm text-muted-foreground line-clamp-2">
                        {description}
                      </span>
                    ) : null}
                  </span>
                </Label>
              );
            })}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            <Trans>Cancel</Trans>
          </Button>
          {addScopes.map((scope) => (
            <Button
              key={scope}
              disabled={busy || selected.size === 0}
              onClick={() => void add(scope)}
            >
              {adding === scope ? <Spinner aria-hidden="true" className="size-4" /> : null}
              <span>
                {scope === 'project' ? (
                  adding === scope ? (
                    <Trans>Adding to brain</Trans>
                  ) : (
                    <Trans>Add to brain</Trans>
                  )
                ) : adding === scope ? (
                  <Trans>Adding to Global</Trans>
                ) : (
                  <Trans>Add to Global</Trans>
                )}
              </span>
            </Button>
          ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
